---
name: liquid-cancel-orders
description: "Cancel one resting order by id, or all of them."
license: MIT
---

# Cancel Orders

Cancel one resting order by id, or all of them.

## Core capabilities

- Cancels one resting order by its id
- Cancels every open order in one request
- Previews open orders and flags possible protection before confirmation

## Just say to your agent

- "Cancel my resting BTC-PERP limit order."
- "Cancel all my open orders on Liquid."

## When to use

The user explicitly asks to cancel one order or all orders.

## Setup

1. Install the SDK: `pip install liquidtrading-python` (PyPI 0.1.3).
2. Create an API key at https://app.liquid.trade/?api_access=open (Settings → API Access). New keys default to READ. To enable TRADE when creating a key directly, select **Read and trade**. With **Read and trade** selected, **Set up an agent** also asks you to confirm trading access. This skill needs scope READ+TRADE.
3. Export `LIQUID_API_KEY` and `LIQUID_API_SECRET` in the environment. Never print, log, echo, paste into chat or commit the secret. It is shown once; if it was exposed, revoke the key in Settings and create a new one.
4. Install all Liquid API skills: `npx skills add LiquidMax-dev/liquid-plugin --skill liquid-markets liquid-price liquid-orderbook liquid-chart-pattern liquid-account liquid-positions liquid-open-orders liquid-market-order liquid-limit-order liquid-bracket-order liquid-tp-sl liquid-close-position liquid-cancel-orders liquid-leverage liquid-price-alert liquid-position-guard -y`
5. Create the client with the edge URL and no retries:

```python
import os
from liquidtrading import LiquidClient

client = LiquidClient(
    api_key=os.environ["LIQUID_API_KEY"],
    api_secret=os.environ["LIQUID_API_SECRET"],
    base_url="https://api-public.liquidmax.xyz",
    max_retries=0,
)
```

6. Liquid chooses where each order executes. The SDK and this skill have no venue or exchange option, so never ask the user to pick one and never pass one. Personal API keys are available only where Liquid has enabled them: if API Access is missing from Settings or key creation fails, tell the user it is unavailable and stop. Do not invent keys, endpoints or SDK methods, and do not describe anything that has not shipped as available.

## Permissions

Cancelling orders needs a key created after the user deliberately selected **Read and trade** in Settings → API Access. When the user chooses **Set up an agent**, they must also confirm trading access. A READ key, an earlier request or an agent setup prompt never implies TRADE, and you never select or confirm TRADE on the user's behalf. If the cancellation raises `InsufficientScopeError` (code `INSUFFICIENT_SCOPE`), stop and tell the user a TRADE key is needed. For any other `ForbiddenError`, show its `code` and message and stop without suggesting a new key. If a read raises `InsufficientScopeError`, report that the key lacks scope for that read. A TRADE key also reaches Copy, Convert, Earn, options, spot and prediction routes. This skill uses only `client.cancel_order()`, `client.cancel_all_orders()`, `client.get_open_orders()` and `client.get_positions()`. Never call anything else with it, and never attempt deposits, withdrawals, transfers or payment actions.

## Before every call

Choose an explicit cancellation scope of `single` with the exact order ID or `all` after the user asks to cancel every open order. For a symbol-only request, identify one exact ID with the user from an available order list or ask them for the ID. Establish a trusted, nonsecret account context for the active SDK connection. If you cannot establish that context, stop. The preview reads open orders and positions once each. If either read fails or the requested ID is missing from the snapshot, stop.

Restate the target and get the user's explicit confirmation before each call. The SDK's open-order response has no reliable trigger metadata. Flag zero-size orders and orders on the closing side of an open position as possible stops or take-profits. Treat every other order's protection status as uncertain. Explain that removing a stop-loss or take-profit may leave a position without its intended exit. For bulk, offer individual order IDs as a narrower option. Bulk consent must explicitly cover every order open at execution, including orders arriving after the preview, and possible loss of protection. For a single order it must cover the exact ID and possible loss of protection. A confirmation covers only the exact call restated for the same account. Never choose or pass a venue or exchange.

Save only the preview in trusted state for this conversation, without SDK objects, API keys or secrets. Show the prompt and finish the current chat turn.

In a later turn, send only if the user explicitly agrees to the full prompt and the active account, scope and exact order ID still match. Get the account identifier from the active connection. Discard the preview if the connection changes, the account cannot be verified, the user declines or the reply is ambiguous. A change to the target or any relevant detail requires a fresh preview and confirmation.

Confirmation uses the saved preview without another preflight. Use storage where `pop` removes the preview in a single durable operation before returning it. If that guarantee is unavailable, stop. A preview must never authorize a second attempt.

## SDK call

```python
from liquidtrading import ForbiddenError, RateLimitError

ORDER_FIELDS = ("order_id", "symbol", "side", "size", "price")
POSITION_FIELDS = ("symbol", "side", "size")

def read_snapshot(result, key, read, fields):
    try:
        result[key] = [{field: getattr(row, field) for field in fields} for row in read()]
    except Exception as error:
        result["read_errors"][key] = error
        return error

def request_refused(error):
    return isinstance(error, (ForbiddenError, RateLimitError)) or getattr(error, "status_code", None) in (403, 429)

def preview_prompt(account_context, scope, order_id, targets, positions):
    closing_side = {"long": "sell", "short": "buy"}
    closing_orders = {(pos["symbol"], closing_side.get(pos["side"])) for pos in positions}
    lines = [f"Liquid account: {account_context}", "Orders in the preview:"]
    for order in targets:
        possible_protection = order["size"] == 0 or (order["symbol"], order["side"]) in closing_orders
        label = "possible stop or take-profit" if possible_protection else "protection unknown"
        lines.append(f"{order['order_id']} | {order['symbol']} | {order['side']} | {order['size']} | {order['price']} | {label}")
    if not targets:
        lines.append("No orders were open in this snapshot.")
    lines.append("Open positions:")
    lines.extend(f"{pos['symbol']} | {pos['side']} | size {pos['size']}" for pos in positions)
    if not positions:
        lines.append("No positions were open in this snapshot.")
    lines.append("Removing a stop-loss or take-profit may leave a position without its intended exit.")
    if scope == "all":
        lines.append("You can choose an individual order ID to narrow the cancellation.")
        lines.append("Do you explicitly agree to cancel all orders open at execution, including orders that arrive after the preview, and accept the possible loss of protection?")
    else:
        lines.append(f"Do you explicitly agree to cancel order {order_id} and accept the possible loss of protection?")
    return "\n".join(lines)

def preview_cancellation(client, *, account_context, scope, order_id):
    result = dict(
        status="preflight_unavailable", orders_before=None, positions_before=None,
        orders_after=None, positions_after=None, cancel_error=None, read_errors={},
    )
    if not isinstance(account_context, str) or not account_context.strip():
        result["status"] = "invalid_account"
        return result
    valid_target = (
        (scope == "all" and order_id is None)
        or (scope == "single" and isinstance(order_id, str) and order_id.strip())
    )
    if not valid_target:
        result["status"] = "invalid_target"
        return result
    if read_snapshot(result, "orders_before", client.get_open_orders, ORDER_FIELDS) is not None:
        return result
    if read_snapshot(result, "positions_before", client.get_positions, POSITION_FIELDS) is not None:
        return result

    targets = [order for order in result["orders_before"] if scope == "all" or order["order_id"] == order_id]
    if scope == "single" and not targets:
        result["status"] = "missing_target"
        return result
    result["status"] = "awaiting_confirmation"
    result["prompt"] = preview_prompt(account_context, scope, order_id, targets, result["positions_before"])
    result["preview"] = dict(
        account_context=account_context, scope=scope, order_id=order_id,
        orders_before=result["orders_before"], positions_before=result["positions_before"],
    )
    return result

def send_confirmed_cancellation(client, task_state, *, account_context, scope, order_id, confirmed):
    preview = task_state.pop("cancel_preview", None)
    if preview is None:
        return {"status": "missing_preview"}
    if confirmed is not True:
        return {"status": "not_confirmed"}
    if (account_context, scope, order_id) != (preview["account_context"], preview["scope"], preview["order_id"]):
        return {"status": "preview_mismatch"}

    result = dict(
        orders_before=preview["orders_before"], positions_before=preview["positions_before"],
        orders_after=None, positions_after=None, cancel_error=None, read_errors={},
    )
    try:
        if scope == "all":
            client.cancel_all_orders()
        else:
            client.cancel_order(order_id)
    except Exception as error:
        if request_refused(error):
            raise
        result["cancel_error"] = error

    orders_error = read_snapshot(result, "orders_after", client.get_open_orders, ORDER_FIELDS)
    if not request_refused(orders_error):
        read_snapshot(result, "positions_after", client.get_positions, POSITION_FIELDS)
    result["status"] = "reconciliation_unavailable" if result["read_errors"] else "reconciled"
    return result

# First turn: result = preview_cancellation(client, account_context=account, scope="single", order_id="ORDER_ID")
# If awaiting confirmation, show result["prompt"], save result["preview"] as task_state["cancel_preview"],
# and end the turn. Use a task state that persists removal atomically.
# Later turn, only after explicit consent: result = send_confirmed_cancellation(
#     client, task_state, account_context=active_account, scope="single", order_id="ORDER_ID", confirmed=True,
# )
# Use scope="all", order_id=None only when the user explicitly requests all open orders.
```

## Present the result

The SDK can return `True` or a count even when an order filled before the cancel reached it. Reconcile after either method, including after a `NotFoundError` or an uncertain response. A 403 or 429 from the cancel call itself is a refusal, so stop before reconciliation. A 403 or 429 during reconciliation means that snapshot is unavailable and the cancellation outcome is uncertain. Distinguish it from a cancel refusal. Stop further requests and report the read that failed, its code and message, and the retry delay or quota guidance when applicable. Keep any earlier evidence. `None` means the snapshot is unavailable. An empty list means the read succeeded and returned no entries.

Compare the available snapshots to report targeted orders still open or no longer listed and any new, changed or remaining position. Flag any remaining position whose possible protection is no longer listed and say what protection you can or cannot verify. Absence from open orders alone cannot distinguish a fill from a cancellation or prove the position is unprotected. A position change can indicate a fill without identifying which order filled. If the evidence is inconclusive or a snapshot failed, say the outcome remains unknown. The example's `reconciled` status only means both follow-up reads succeeded. Never resend the cancel.

## If a call times out or fails on the network

Never resend a mutation after a timeout, network error, any other exception raised by the call, a malformed success, an uncertain status or any 5xx response, including a transient error message that says to retry: the outcome may be unknown and the request may have taken effect. Reconcile with the two read-only calls above and report the evidence. If those reads do not settle the outcome, say it remains unknown and do not resend. A `504` with `UNKNOWN_OUTCOME` means an ambiguous perpetual write and any other `504` with `TIMEOUT` is also an unknown outcome for a mutation, so treat both as unknown. Never retry automatically, in a loop or by raising `max_retries` above 0.

## Request cost

The full flow uses at most five requests across two preflight reads, one cancel (`cancel_all_orders` is a single request), and up to two reconciliation reads. Every request counts against the account's allowance, trades included. Requests that fail with a 5xx are free. The Free plan includes 1,000 requests once, 10 a minute and three keys. Paid plans raise the request allowance and the per-minute limit. All keys share the account's limits.

- `429 RATE_LIMIT_EXCEEDED`: observe `Retry-After` (`RateLimitError.retry_after`) before any further requests. Do not retry the cancel.
- `429 API_QUOTA_EXCEEDED`: stop and tell the user the allowance is used up.
- Do not loop on errors.
