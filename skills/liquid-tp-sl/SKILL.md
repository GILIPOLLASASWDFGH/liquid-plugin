---
name: liquid-tp-sl
description: "Add or move the take-profit and stop-loss on an open position."
license: MIT
---

# Set TP/SL

Add or move the take-profit and stop-loss on an open position.

## Core capabilities

- Adds a take-profit, a stop-loss or both to an open position
- Moves existing levels and leaves the one you do not name unchanged
- Checks that the levels sit on the correct side of the position

## Just say to your agent

- "Set a stop-loss at 2,300 on my ETH-PERP position."
- "Move the take-profit on BTC-PERP to 115,000 and keep the stop."

## When to use

The user explicitly asks to add or change a take-profit or stop-loss on a position that is already open.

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

This skill places real orders on the user's account, so it needs a key created after the user deliberately selected **Read and trade** in Settings → API Access. When the user chooses **Set up an agent**, they must also confirm trading access. A READ key, an earlier request or an agent setup prompt never implies TRADE, and you never select or confirm TRADE on the user's behalf. If a call raises `InsufficientScopeError` (code `INSUFFICIENT_SCOPE`), stop and tell the user a TRADE key is needed. For any other `ForbiddenError`, show its `code` and message and stop without suggesting a new key. Handle these refusals before any reconciliation and never look for another key or workaround. A TRADE key also reaches Copy, Convert, Earn, options, spot and prediction routes. This skill uses only `client.set_tp_sl()` and the read calls it names. Never call anything else with it, and never attempt deposits, withdrawals, transfers or payment actions.

## SDK call

```python
positions = client.get_positions()
pos = next((p for p in positions if p.symbol == "ETH-PERP"), None)
if pos is None:
    raise ValueError("No open ETH-PERP position; no TP/SL update was sent.")

ticker = client.get_ticker(pos.symbol)
mark = ticker.mark_price
if mark is None:
    raise ValueError("Current mark price is unavailable; no TP/SL update was sent.")

tp = None   # set when a take-profit was requested
sl = 2300.0 # set when a stop-loss was requested
if tp is None and sl is None:
    raise ValueError("At least one TP or SL must be requested; no update was sent.")
if pos.side not in ("long", "short"):
    raise ValueError(f"Unknown position side {pos.side!r}; no TP/SL update was sent.")
if sl is not None:
    valid_sl = sl < mark if pos.side == "long" else sl > mark
    if not valid_sl:
        raise ValueError("Stop-loss must be strictly beyond the current mark; no update was sent.")
if tp is not None:
    valid_tp = tp > mark if pos.side == "long" else tp < mark
    if not valid_tp:
        raise ValueError("Take-profit must be strictly beyond the current mark; no update was sent.")

# Run this mutation only after the user explicitly confirms this TP/SL update.
result = client.set_tp_sl(pos.symbol, tp=tp, sl=sl)
# result.tp and result.sl are dicts (or None)
if tp is not None and (result.tp is None or result.tp.get("status") != "set"):
    raise RuntimeError(f"Take-profit was not confirmed as set: {result.tp}")
if sl is not None and (result.sl is None or result.sl.get("status") != "set"):
    raise RuntimeError(f"Stop-loss was not confirmed as set: {result.sl}")
```

## Present the result

At least one of `tp` or `sl` must be given. Validate every requested TP and SL against the ticker's current mark: for a long, SL must be below the mark and TP above; for a short, reverse the comparisons. Equality is invalid, and an unknown position side cannot be validated. Positions do not provide a current mark, so read the ticker after selecting the open position. If the position is absent or the ticker read fails or has no mark, stop without sending an update. The SDK does not return the levels currently set, so ask the user for the old level if they want to compare. `NotFoundError` means there is no open position for that symbol. HTTP 200 can still report a requested leg with `status: error`; require `status == "set"` for every requested leg before reporting protection. An omitted leg may be `None` because it was not requested; never treat that as a set leg. If a requested leg is missing or not set, report the partial failure and do not blindly resend the mutation. A failed stop update can leave the position unprotected, because the previous stop may already be cancelled. Tell the user the stop is in an unknown state, ask them to check it in the Liquid app now and do not resend.

## Before every call

Restate the order (symbol, side, USD size, leverage, order type, TP/SL) and get the user's explicit confirmation before each call. Never invent a size, price, leverage or level; if the user did not give one, ask. A confirmation covers only the exact call restated: ask again for a changed parameter, a repeated call or each loop iteration. Never choose or pass a venue or exchange.

## If a call times out or fails on the network

Never resend a mutation after a timeout, network error, any other exception raised by the call, a malformed success, an uncertain status or any 5xx response, including a transient error message that says to retry: the outcome may be unknown and the request may have taken effect. Reconcile with read-only calls such as `client.get_open_orders()` and `client.get_positions()` and report the evidence. If those reads do not settle the outcome, say it remains unknown and do not resend. A `504` with `UNKNOWN_OUTCOME` means an ambiguous perpetual write and any other `504` with `TIMEOUT` is also an unknown outcome for a mutation, so treat both as unknown. Never retry automatically, in a loop or by raising `max_retries` above 0. Only a new order the user explicitly confirms after reconciliation may be sent.

## Request cost

For a successful update, one request reads the position, one reads the ticker, and one sends the update. Missing positions, failed ticker reads, and invalid levels stop before the update. Every request counts against the account's allowance, trades included; a request that fails with a 5xx is not charged. Free plan: 1,000 requests once, 10 a minute, three keys; paid plans raise the requests and the per-minute limit. All keys share the account's limits.

- `429 RATE_LIMIT_EXCEEDED`: wait for `Retry-After` (`RateLimitError.retry_after`), then try again once.
- `429 API_QUOTA_EXCEEDED`: stop and tell the user the allowance is used up.
- Do not loop on errors.
