---
name: liquid-bracket-order
description: "Enter a position with a take-profit and a stop-loss attached in one request."
license: MIT
---

# Order with TP/SL

Enter a position with a take-profit and a stop-loss attached in one request.

## Core capabilities

- Enters a position with take-profit and stop-loss in one request
- Checks that the levels sit on the correct side of the entry price
- Restates entry, TP, SL and risk before you confirm

## Just say to your agent

- "Use 250 USD margin for a BTC-PERP long at 4x (1,000 USD notional), TP 112,000 and SL 104,000."
- "Use 100 USD margin for an ETH-PERP short at 3x (300 USD notional), TP 2,200 and SL 2,550, at market."

## When to use

The user explicitly asks to enter a position and attach a take-profit and a stop-loss, and has given both levels.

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

This skill places real orders on the user's account, so it needs a key created after the user deliberately selected **Read and trade** in Settings → API Access. When the user chooses **Set up an agent**, they must also confirm trading access. A READ key, an earlier request or an agent setup prompt never implies TRADE, and you never select or confirm TRADE on the user's behalf. If a call raises `InsufficientScopeError` (code `INSUFFICIENT_SCOPE`), stop and tell the user a TRADE key is needed. For any other `ForbiddenError`, show its `code` and message and stop without suggesting a new key. Handle these refusals before any reconciliation and never look for another key or workaround. A TRADE key also reaches Copy, Convert, Earn, options, spot and prediction routes. This skill uses only `client.place_order()` and the read calls it names. Never call anything else with it, and never attempt deposits, withdrawals, transfers or payment actions.

## SDK call

```python
order = client.place_order(
    symbol="BTC-PERP",
    side="buy",
    type="market",       # or "limit" with price=...
    size=250.0,          # USD margin; at 4x this opens about 1,000 USD notional
    leverage=4,
    tp=112000.0,
    sl=104000.0,
)
if order.tp is None or order.sl is None:
    raise RuntimeError("The entry may be live without confirmed TP/SL protection; inspect read-only state and do not resend.")
```

## Present the result

Before sending, check against the entry or current mark price: for a buy, `sl` below entry and `tp` above; for a sell, `sl` above entry and `tp` below. If a level is on the wrong side, tell the user and do not send. `place_order.size` is USD margin; notional is `size * leverage`. If the user gives notional, divide it by the confirmed leverage and restate both amounts before confirmation. After the call, require `order.tp` and `order.sl` to be present for every requested leg. A missing leg means protection was not confirmed, even if the order itself was accepted: report the position as live without that protection, explain the result, and never blindly resend the entry or bracket mutation.

## Before every call

Restate the order (symbol, side, USD margin, USD notional, leverage, order type, TP/SL) and get the user's explicit confirmation before each call. Never invent a size, price, leverage or level; if the user did not give one, ask. A confirmation covers only the exact call restated: ask again for a changed parameter, a repeated call or each loop iteration. Never choose or pass a venue or exchange.

## If a call times out or fails on the network

Never resend a mutation after a timeout, network error, any other exception raised by the call, a malformed success, an uncertain status or any 5xx response, including a transient error message that says to retry: the outcome may be unknown and the request may have taken effect. Reconcile with read-only calls such as `client.get_open_orders()` and `client.get_positions()` and report the evidence. If those reads do not settle the outcome, say it remains unknown and do not resend. A `504` with `UNKNOWN_OUTCOME` means an ambiguous perpetual write and any other `504` with `TIMEOUT` is also an unknown outcome for a mutation, so treat both as unknown. Never retry automatically, in a loop or by raising `max_retries` above 0. Only a new order the user explicitly confirms after reconciliation may be sent.

## Request cost

One request for the order, plus one for the price read used to check the levels. Every request counts against the account's allowance, trades included; a request that fails with a 5xx is not charged. Free plan: 1,000 requests once, 10 a minute, three keys; paid plans raise the requests and the per-minute limit. All keys share the account's limits.

- `429 RATE_LIMIT_EXCEEDED`: wait for `Retry-After` (`RateLimitError.retry_after`), then try again once.
- `429 API_QUOTA_EXCEEDED`: stop and tell the user the allowance is used up.
- Do not loop on errors.
