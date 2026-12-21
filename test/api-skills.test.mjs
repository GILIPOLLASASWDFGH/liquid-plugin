import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const repoRoot = resolve(import.meta.dirname, "..");
const skillsDir = join(repoRoot, "skills");
const spec = readFileSync(join(repoRoot, "docs/specs/SPEC-api-skills-20261014.md"), "utf8");

function catalog() {
  const rows = [];
  for (const line of spec.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 8 || !/^liquid-[a-z-]+$/.test(cells[1])) continue;
    rows.push({ slug: cells[1], scope: cells[4], description: cells[6] });
  }
  return rows;
}

function load(slug) {
  const text = readFileSync(join(skillsDir, slug, "SKILL.md"), "utf8");
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, `${slug}: front matter`);
  return { text, front: parse(match[1]), body: match[2] };
}

function section(body, heading) {
  const match = body.match(new RegExp(`^## ${heading}\\n\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))`, "m"));
  assert.ok(match, `missing section ${heading}`);
  return match[1].trim();
}

function pythonExample(slug, heading) {
  const { body } = load(slug);
  const text = section(body, heading);
  const match = text.match(/```python\n([\s\S]*?)\n```/);
  assert.ok(match, `${slug}: Python example in ${heading}`);
  return match[1];
}

const runGuardHarness = String.raw`
import ast, json, re, sys, types

source = sys.stdin.read()
case = json.loads(sys.argv[1])
source = re.sub(r"(?m)^last_stop = [^#]+(?=#)", f"last_stop = {case['last_stop']}", source, count=1)
source = re.sub(r"(?m)^trigger_gain = [^#]+(?=#)", f"trigger_gain = {case.get('trigger_gain', 0.0)}", source, count=1)
source = re.sub(r"(?m)^trail = [^#]+(?=#)", f"trail = {case.get('trail', 0.015)}", source, count=1)
tree = ast.parse(source)

events = {"prompts": [], "mutations": [], "reads": 0, "tickers": 0, "sleep_stops": []}
answers = iter(case["answers"])
class Position:
    symbol = "BTC-PERP"
    side = case["side"]
    entry_price = case["entry"]
class Client:
    def get_positions(self):
        events["reads"] += 1
        return [Position()] if events["reads"] == 1 else []
    def get_ticker(self, symbol):
        events["tickers"] += 1
        return types.SimpleNamespace(mark_price=case["mark"])
    def set_tp_sl(self, symbol, *, sl):
        events["mutations"].append({"symbol": symbol, "sl": sl})
        if case.get("outcome") == "timeout":
            raise TimeoutError("synthetic unknown outcome")
        return types.SimpleNamespace(sl={"status": case.get("status", "set")})
class FakeTime:
    @staticmethod
    def sleep(_seconds):
        events["sleep_stops"].append(namespace.get("last_stop"))
fake_time = types.ModuleType("time")
fake_time.sleep = FakeTime.sleep
sys.modules["time"] = fake_time
namespace = {
    "client": Client(),
    "input": lambda prompt="": (events["prompts"].append(prompt), next(answers))[1],
}
error = None
try:
    exec(compile(tree, "position-guard-example.py", "exec"), namespace)
except Exception as exc:
    error = f"{type(exc).__name__}: {exc}"
print(json.dumps({**events, "error": error, "last_stop": namespace.get("last_stop")}))
`;

function runGuard(source, scenario) {
  const result = spawnSync("python3", ["-c", runGuardHarness, JSON.stringify(scenario)], {
    encoding: "utf8",
    input: source,
  });
  assert.equal(result.status, 0, `Python guard harness failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout.trim());
}

const runCancelHarness = String.raw`
import json, sys, types

case = json.loads(sys.argv[1])
calls, prompts, cancelled = [], [], []
class LiquidError(Exception):
    def __init__(self, code, message, status_code=None):
        super().__init__(f"[{code}] {message}")
        self.code, self.message, self.status_code = code, message, status_code
class ForbiddenError(LiquidError):
    pass
class InsufficientScopeError(ForbiddenError):
    pass
class RateLimitError(LiquidError):
    def __init__(self, code, message, status_code=None, retry_after=None):
        super().__init__(code, message, status_code)
        self.retry_after = retry_after
sdk = types.ModuleType("liquidtrading")
sdk.LiquidError = LiquidError
sdk.ForbiddenError = ForbiddenError
sdk.InsufficientScopeError = InsufficientScopeError
sdk.RateLimitError = RateLimitError
sys.modules["liquidtrading"] = sdk

def fail(stage):
    code = case.get("errors", {}).get(stage)
    message = f"{stage} response"
    if code == "INSUFFICIENT_SCOPE":
        raise InsufficientScopeError(code, message, 403)
    if code in {"PERSONAL_KEYS_DISABLED", "IP_FORBIDDEN"}:
        raise ForbiddenError(code, message, 403)
    if code in {"RATE_LIMIT_EXCEEDED", "API_QUOTA_EXCEEDED"}:
        raise RateLimitError(code, message, 429, case.get("retry_after"))
    if code == "MALFORMED_SUCCESS":
        raise ValueError(message)
    if code:
        status = {"NOT_FOUND": 404, "UNKNOWN_OUTCOME": 504}.get(code)
        raise LiquidError(code, message, status)

class Client:
    order_reads = position_reads = 0
    def get_open_orders(self):
        calls.append("get_open_orders")
        self.order_reads += 1
        stage = "orders_before" if self.order_reads == 1 else "orders_after"
        fail(stage)
        return [types.SimpleNamespace(**row) for row in case[stage]]
    def get_positions(self):
        calls.append("get_positions")
        self.position_reads += 1
        stage = "positions_before" if self.position_reads == 1 else "positions_after"
        fail(stage)
        return [types.SimpleNamespace(**row) for row in case[stage]]
    def cancel_order(self, order_id):
        calls.append(["cancel_order", order_id])
        fail("cancel")
        cancelled.append(order_id)
        return True
    def cancel_all_orders(self):
        calls.append("cancel_all_orders")
        fail("cancel")
        cancelled.extend(row["order_id"] for row in execution_orders)
        return len(cancelled)

def encode(value):
    if isinstance(value, LiquidError):
        return vars(value)
    if isinstance(value, Exception):
        return {"type": type(value).__name__, "message": str(value)}
    raise TypeError(type(value))

client = Client()
execution_orders = case["orders_before"].copy()
namespace = {}
result = {"calls": calls, "prompts": prompts, "cancelled": cancelled}
exec(compile(sys.stdin.read(), "cancel-orders-example.py", "exec"), namespace)
target = {key: case[key] for key in ("account_context", "scope", "order_id")}
result.update(namespace["preview_cancellation"](client, **target))
result["preview_calls"] = calls.copy()
if "preview" in result:
    prompts.append(result.pop("prompt"))
    task_state = {"cancel_preview": json.loads(json.dumps(result["preview"]))}
    if not case.get("preview_only"):
        execution_orders.extend(case.get("new_orders", []))
        send = namespace["send_confirmed_cancellation"]
        reply_target = {**target, **case.get("reply_target", {})}
        try:
            result.update(send(client, task_state, **reply_target, confirmed=case["consent"]))
        except (ForbiddenError, RateLimitError) as error:
            result["rejected"] = error
        if case.get("repeat"):
            result["replay_status"] = send(client, task_state, **target, confirmed=True)["status"]
print(json.dumps(result, default=encode))
`;

const cancelOrders = [
  { order_id: "btc-sell", symbol: "BTC-PERP", side: "sell", size: 2, price: 95000 },
  { order_id: "eth-buy", symbol: "ETH-PERP", side: "buy", size: 3, price: 3000 },
  { order_id: "eth-zero", symbol: "ETH-PERP", side: "sell", size: 0, price: 3500 },
  { order_id: "btc-buy", symbol: "BTC-PERP", side: "buy", size: 1, price: 97000 },
];
const cancelPositions = [
  { symbol: "BTC-PERP", side: "long", size: 2 },
  { symbol: "ETH-PERP", side: "short", size: 3 },
];

function runCancel(scenario) {
  const fixture = {
    account_context: "Primary account", scope: "single", order_id: "btc-sell", consent: true,
    orders_before: cancelOrders, positions_before: cancelPositions,
    orders_after: [], positions_after: [], ...scenario,
  };
  const result = spawnSync("python3", ["-c", runCancelHarness, JSON.stringify(fixture)], {
    encoding: "utf8",
    input: pythonExample("liquid-cancel-orders", "SDK call"),
  });
  assert.equal(result.status, 0, `Python cancel harness failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout.trim());
}

const rows = catalog();
const tradeRows = rows.filter((r) => r.scope === "READ+TRADE");
const orderSlugs = ["liquid-market-order", "liquid-limit-order", "liquid-bracket-order", "liquid-close-position"];

test("the spec catalog lists 16 skills", () => {
  assert.equal(rows.length, 16);
});

test("skill directories match the catalog slugs", () => {
  const dirs = readdirSync(skillsDir).filter((d) => d.startsWith("liquid-")).sort();
  assert.deepEqual(dirs, rows.map((r) => r.slug).sort());
});

test("front matter matches the coinvest keys, slug and catalog description", () => {
  const coinvestKeys = Object.keys(load("coinvest").front).sort();
  for (const row of rows) {
    const { front } = load(row.slug);
    assert.deepEqual(Object.keys(front).sort(), coinvestKeys, row.slug);
    assert.equal(front.name, row.slug);
    assert.match(front.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(front.description.length <= 155, `${row.slug}: description is ${front.description.length} characters`);
    assert.equal(front.description, row.description);
    assert.equal(front.license, load("coinvest").front.license);
  }
});

test("every skill carries the shared setup and request-cost text", () => {
  const setups = new Set();
  for (const row of rows) {
    const { body } = load(row.slug);
    for (const needle of ["api-public.liquidmax.xyz", "LIQUID_API_KEY", "LIQUID_API_SECRET", "max_retries=0", "pip install liquidtrading-python", "https://app.liquid.trade/?api_access=open", "RATE_LIMIT_EXCEEDED", "API_QUOTA_EXCEEDED", "Retry-After"]) {
      assert.ok(body.includes(needle), `${row.slug}: missing ${needle}`);
    }
    setups.add(section(body, "Setup").replace(/needs scope \S+\./, "needs scope X."));
  }
  assert.equal(setups.size, 1, "setup text differs between skills");
});

test("every skill has three capabilities and two examples", () => {
  for (const row of rows) {
    const { body } = load(row.slug);
    const caps = section(body, "Core capabilities").split("\n").filter((l) => l.startsWith("- "));
    const examples = section(body, "Just say to your agent").split("\n").filter((l) => /^- ".+"$/.test(l));
    assert.equal(caps.length, 3, row.slug);
    assert.equal(examples.length, 2, row.slug);
  }
});

test("the scope in the setup matches the catalog", () => {
  for (const row of rows) {
    assert.ok(section(load(row.slug).body, "Setup").includes(`needs scope ${row.scope}.`), row.slug);
  }
});

test("READ+TRADE skills carry the confirmation rule and fail closed on unknown mutations", () => {
  assert.equal(tradeRows.length, 8);
  for (const row of tradeRows) {
    const { body } = load(row.slug);
    assert.match(body, /explicit confirmation before each call/, `${row.slug}: confirmation rule`);
    assert.match(body, /Never resend a mutation after a timeout, network error, any other exception raised by the call, a malformed success, an uncertain status or any 5xx response/, `${row.slug}: no-resend rule`);
    assert.match(body, /read-only calls/ , `${row.slug}: reconciliation is read-only`);
    assert.match(body, /do not resend/, `${row.slug}: unresolved outcomes stay blocked`);
  }
});

test("READ skills do not call trade methods", () => {
  for (const row of rows.filter((r) => r.scope === "READ")) {
    assert.doesNotMatch(load(row.slug).body, /place_order\(|close_position\(|set_tp_sl\(|cancel_order\(|cancel_all_orders\(|update_leverage\(|update_margin\(/, row.slug);
  }
});

test("orders convert notional into USD margin, and closes use rounded coin units", () => {
  for (const slug of orderSlugs.filter((name) => name !== "liquid-close-position")) {
    assert.match(load(slug).body, /USD margin/, slug);
    assert.match(load(slug).body, /(?:resulting )?notional is `size \* leverage`/, slug);
    assert.match(load(slug).body, /divide(?: it)? by (?:the )?confirmed leverage/, slug);
    assert.match(load(slug).body, /Restate the order \(symbol, side, USD margin, USD notional, leverage, order type, TP\/SL\) and get the user's explicit confirmation/, slug);
  }
  const close = load("liquid-close-position").body;
  assert.match(close, /coin units/);
  assert.match(close, /never a USD amount/);
  assert.match(close, /get_ticker\(pos\.symbol\)\.mark_price/);
  assert.match(close, /ROUND_DOWN/);
  assert.match(close, /close_size <= 0/);
  assert.match(close, /estimated_usd/);
});

test("leverage and protection examples enforce their venue contracts", () => {
  const leverage = load("liquid-leverage").body;
  assert.match(leverage, /No open BTC-PERP position/);
  assert.match(leverage, /confirmed_is_cross/);
  assert.match(leverage, /cannot switch margin mode/i);
  assert.match(leverage, /For a new position, pass leverage to `place_order`/);

  const bracket = load("liquid-bracket-order").body;
  assert.match(bracket, /order\.tp is None or order\.sl is None/);
  assert.match(bracket, /position as live without that protection/);
  const tpSl = load("liquid-tp-sl").body;
  assert.match(tpSl, /result\.sl is None or result\.sl\.get\("status"\) != "set"/);
  assert.match(tpSl, /every requested leg/);
  assert.match(tpSl, /do not blindly resend/);
});

const cancelReads = ["get_open_orders", "get_positions"];
const cancelRefusals = {
  INSUFFICIENT_SCOPE: 403, PERSONAL_KEYS_DISABLED: 403, IP_FORBIDDEN: 403,
  RATE_LIMIT_EXCEEDED: 429, API_QUOTA_EXCEEDED: 429,
};

test("cancel preview shows exact IDs and flags closing-side and zero-size orders before consent", () => {
  const result = runCancel({ scope: "all", order_id: null, preview_only: true });
  assert.deepEqual(result.calls, cancelReads);
  assert.equal(result.status, "awaiting_confirmation");
  assert.deepEqual(result.cancelled, []);
  const [prompt] = result.prompts;
  for (const id of ["btc-sell", "eth-buy", "eth-zero"]) {
    assert.match(prompt, new RegExp(`${id}[^\\n]*possible (?:stop|protection)`, "i"));
  }
  assert.match(prompt, /btc-buy[^\n]*protection (?:uncertain|unknown)/i);
  assert.match(prompt, /BTC-PERP.*long/);
  assert.match(prompt, /ETH-PERP.*short/);
  assert.match(prompt, /stop-loss or take-profit/i);
  assert.match(prompt, /open at execution.*arrive after the preview/i);
  assert.match(prompt, /individual order ID/i);
});

test("cancel single-order preview requests consent for its exact ID even if protection is unclassified", () => {
  const result = runCancel({ order_id: "btc-buy", consent: false });
  assert.deepEqual(result.calls, cancelReads);
  assert.equal(result.status, "not_confirmed");
  assert.match(result.prompts[0], /cancel order btc-buy/i);
  assert.match(result.prompts[0], /btc-buy[^\n]*buy[^\n]*1[^\n]*97000[^\n]*protection (?:uncertain|unknown)/i);
  assert.match(result.prompts[0], /possible loss of protection/i);
  assert.match(result.prompts[0], /Primary account/);
  assert.doesNotMatch(result.prompts[0], /eth-buy|btc-sell/);
});

test("cancel preview keeps only the account, target and plain order and position facts", () => {
  const orders = cancelOrders.map((order) => ({ ...order, timestamp: 1, extra: "omitted" }));
  const positions = cancelPositions.map((position) => ({ ...position, margin_used: 10, extra: "omitted" }));
  const result = runCancel({ preview_only: true, orders_before: orders, positions_before: positions });
  assert.deepEqual(result.preview, {
    account_context: "Primary account", scope: "single", order_id: "btc-sell",
    orders_before: cancelOrders, positions_before: cancelPositions,
  });
  assert.deepEqual(result.calls, cancelReads);
  assert.deepEqual(result.cancelled, []);
});

test("cancel preflight rejects missing targets and any response besides explicit confirmation", () => {
  const missing = runCancel({ order_id: "missing" });
  assert.deepEqual(missing.calls, cancelReads);
  assert.equal(missing.status, "missing_target");
  assert.deepEqual(missing.prompts, []);
  for (const orderId of ["btc-sell", null]) {
    for (const consent of [false, null, 1, "yes"]) {
      const result = runCancel({ scope: orderId ? "single" : "all", order_id: orderId, consent, repeat: true });
      assert.deepEqual(result.calls, cancelReads);
      assert.equal(result.status, "not_confirmed");
      assert.equal(result.replay_status, "missing_preview");
      assert.deepEqual(result.cancelled, []);
    }
  }
});

test("cancel preflight needs explicit scope and a known account before making requests", () => {
  for (const target of [
    { scope: null, order_id: null }, { scope: "single", order_id: null },
    { scope: "single", order_id: " " }, { scope: "all", order_id: "btc-sell" },
  ]) {
    const result = runCancel(target);
    assert.equal(result.status, "invalid_target");
    assert.deepEqual(result.calls, []);
  }
  const result = runCancel({ account_context: null });
  assert.equal(result.status, "invalid_account");
  assert.deepEqual(result.calls, []);
});

test("cancel consent cannot switch accounts, scopes or order IDs or reuse an earlier preview", () => {
  for (const replyTarget of [
    { account_context: "Different account" }, { scope: "all", order_id: null },
    { order_id: "eth-buy" }, { order_id: null },
  ]) {
    const result = runCancel({ reply_target: replyTarget, repeat: true });
    assert.equal(result.status, "preview_mismatch");
    assert.equal(result.replay_status, "missing_preview");
    assert.deepEqual(result.calls, cancelReads);
    assert.deepEqual(result.cancelled, []);
  }
  const narrowed = runCancel({
    scope: "all", order_id: null, reply_target: { scope: "single", order_id: "btc-sell" }, repeat: true,
  });
  assert.equal(narrowed.status, "preview_mismatch");
  assert.equal(narrowed.replay_status, "missing_preview");
  assert.deepEqual(narrowed.calls, cancelReads);
  assert.deepEqual(narrowed.cancelled, []);
});

test("cancel preflight stops on either failed read and keeps earlier evidence and error details", () => {
  for (const [stage, calls] of [["orders_before", cancelReads.slice(0, 1)], ["positions_before", cancelReads]]) {
    for (const code of [...Object.keys(cancelRefusals), "CONNECTION_ERROR"]) {
      const result = runCancel({ errors: { [stage]: code }, retry_after: 7 });
      assert.deepEqual(result.calls, calls);
      assert.equal(result.status, "preflight_unavailable");
      assert.deepEqual(result.orders_before, stage === "orders_before" ? null : cancelOrders);
      assert.equal(result.positions_before, null);
      assert.deepEqual(result.prompts, []);
      assert.equal(result.cancel_error, null);
      assert.deepEqual(result.read_errors, { [stage]: {
        code, message: `${stage} response`, status_code: cancelRefusals[code] ?? null,
        ...(cancelRefusals[code] === 429 && { retry_after: 7 }),
      } });
    }
  }
});

test("cancel single and bulk examples write once and reconcile changed orders and positions", () => {
  for (const orderId of ["btc-sell", null]) {
    const newOrder = { ...cancelOrders[0], order_id: "arrived-after-preview" };
    const ordersAfter = orderId ? cancelOrders.slice(1) : [];
    const positionsAfter = [{ symbol: "BTC-PERP", side: "long", size: 1 }];
    const result = runCancel({
      scope: orderId ? "single" : "all", order_id: orderId, new_orders: [newOrder],
      orders_after: ordersAfter, positions_after: positionsAfter, repeat: true,
    });
    assert.deepEqual(result.preview_calls, cancelReads);
    assert.deepEqual(result.calls, [
      ...cancelReads, orderId === null ? "cancel_all_orders" : ["cancel_order", orderId], ...cancelReads,
    ]);
    assert.equal(result.status, "reconciled");
    assert.equal(result.replay_status, "missing_preview");
    assert.deepEqual(result.cancelled, orderId ? [orderId] : [...cancelOrders, newOrder].map((row) => row.order_id));
    assert.doesNotMatch(result.prompts[0], /arrived-after-preview/);
    assert.equal(result.cancel_error, null);
    assert.deepEqual(result.orders_before, cancelOrders);
    assert.deepEqual(result.positions_before, cancelPositions);
    assert.deepEqual(result.orders_after, ordersAfter);
    assert.deepEqual(result.positions_after, positionsAfter);
    assert.deepEqual(result.read_errors, {});
  }
});

test("cancel refusals propagate unchanged and stop reconciliation for both methods", () => {
  for (const [orderId, write] of [["btc-sell", ["cancel_order", "btc-sell"]], [null, "cancel_all_orders"]]) {
    for (const [code, status] of Object.entries(cancelRefusals)) {
      const result = runCancel({
        scope: orderId ? "single" : "all", order_id: orderId, errors: { cancel: code }, retry_after: 9, repeat: true,
      });
      assert.deepEqual(result.calls, [...cancelReads, write]);
      assert.equal(result.replay_status, "missing_preview");
      assert.deepEqual(result.rejected, {
        code, message: "cancel response", status_code: status, ...(status === 429 && { retry_after: 9 }),
      });
      assert.deepEqual(result.cancelled, []);
    }
  }
});

test("cancel reconciliation refusals preserve prior snapshots and stop all further reads", () => {
  for (const [orderId, write] of [["btc-sell", ["cancel_order", "btc-sell"]], [null, "cancel_all_orders"]]) {
    for (const [stage, reads] of [["orders_after", cancelReads.slice(0, 1)], ["positions_after", cancelReads]]) {
      for (const [code, status] of Object.entries(cancelRefusals)) {
        const result = runCancel({
          scope: orderId ? "single" : "all", order_id: orderId, errors: { [stage]: code, cancel: "UNKNOWN_OUTCOME" },
          retry_after: 11, orders_after: cancelOrders.slice(1),
        });
        assert.deepEqual(result.calls, [...cancelReads, write, ...reads]);
        assert.equal(result.status, "reconciliation_unavailable");
        assert.equal(result.rejected, undefined, "a read refusal is distinct from a cancel refusal");
        assert.equal(result.cancel_error.code, "UNKNOWN_OUTCOME");
        assert.deepEqual(result.read_errors, { [stage]: {
          code, message: `${stage} response`, status_code: status, ...(status === 429 && { retry_after: 11 }),
        } });
        assert.deepEqual(result.orders_before, cancelOrders);
        assert.deepEqual(result.positions_before, cancelPositions);
        assert.deepEqual(result.orders_after, stage === "orders_after" ? null : cancelOrders.slice(1));
        assert.equal(result.positions_after, null);
      }
    }
  }
});

test("cancel reconciles once after an unclear response and retains either available snapshot", () => {
  for (const code of ["NOT_FOUND", "UNKNOWN_OUTCOME", "CONNECTION_ERROR", "MALFORMED_SUCCESS"]) {
    for (const stage of ["orders_after", "positions_after"]) {
      const result = runCancel({ errors: { cancel: code, [stage]: "CONNECTION_ERROR" }, repeat: true });
      assert.deepEqual(result.calls, [...cancelReads, ["cancel_order", "btc-sell"], ...cancelReads]);
      assert.equal(result.status, "reconciliation_unavailable");
      assert.equal(result.replay_status, "missing_preview");
      if (code === "MALFORMED_SUCCESS") {
        assert.deepEqual(result.cancel_error, { type: "ValueError", message: "cancel response" });
      } else {
        assert.equal(result.cancel_error.code, code);
      }
      assert.equal(result.read_errors[stage].code, "CONNECTION_ERROR");
      assert.equal(result[stage], null, "a failed read must stay distinguishable from an empty snapshot");
      assert.deepEqual(result[stage === "orders_after" ? "positions_after" : "orders_after"], []);
    }
  }
});

test("cancel instructions explain the scope of consent, uncertainty and request cost", () => {
  const { body } = load("liquid-cancel-orders");
  const present = section(body, "Present the result");
  assert.match(present, /absence from open orders alone cannot distinguish a fill from a cancellation/i);
  assert.match(present, /say (?:the outcome|it) remains unknown/i);
  assert.match(present, /remaining position.*protection/i);
  assert.match(present, /reconciliation.*unavailable.*cancel.*refusal/i);
  const before = section(body, "Before every call");
  assert.match(before, /explicit confirmation before each call/);
  assert.match(before, /finish the current chat turn[\s\S]*?In a later turn, send only if the user explicitly agrees/);
  assert.match(before, /without another preflight/);
  assert.match(section(body, "Request cost"), /two preflight reads, one cancel.*up to two reconciliation reads/i);
});

test("monitor skills state the cost, interval floors and the Free allowance", () => {
  const alertBody = load("liquid-price-alert").body;
  const guardBody = load("liquid-position-guard").body;
  assert.match(alertBody, /under 10 s/);
  assert.match(guardBody, /On Free, use at least 20 s/);
  for (const body of [alertBody, guardBody]) assert.match(body, /Retry-After/);
  const alert = alertBody;
  assert.match(alert, /1,440 (requests )?(per day|a day)/);
  assert.match(alert, /about 16 hours/);
  assert.doesNotMatch(alert, /250 x interval/);
  assert.match(alert, /remaining requests x interval/);
  const guard = guardBody;
  assert.match(guard, /2,880/);
  assert.match(guard, /about 8 hours/);
  assert.match(guard, /if pos is None:[\s\S]*?client\.get_ticker\(pos\.symbol\)\.mark_price/);
  assert.match(guard, /result\.sl\.get\("status"\) != "set"[\s\S]*?return new_stop/);
  assert.match(guard, /last_stop = update_guard_stop\(client, pos, mark, last_stop, trigger_gain, trail, confirm_stop_update\)/);
  assert.match(guard, /tightens the stop relative to the explicitly confirmed current stop while the user maintains exclusive control/i);
  assert.match(guard, /not an API lock or atomic protection/);
  assert.match(guard, /confirm with the user/);
  assert.match(guard, /gain < trigger_gain/);
  assert.match(guard, /proposed < mark/);
  assert.match(guard, /proposed > mark/);
  assert.match(guard, /never under 10 s/);
  assert.match(guard, /On Free, use at least 20 s/);
  assert.match(guard, /Setup and all other skills and keys share/);
});

test("Position Guard executes baseline and exclusivity checks before writing a stop", () => {
  const source = pythonExample("liquid-position-guard", "SDK call");
  const cases = [
    {
      side: "long", entry: 100000, mark: 111000, last_stop: 104000,
      answers: ["y", "n"], expected_baseline: "104000", expected_proposal: 109335,
    },
    {
      side: "short", entry: 110000, mark: 103000, last_stop: 110000,
      answers: ["y", "n"], expected_baseline: "110000", expected_proposal: 104545,
    },
  ];

  for (const scenario of cases) {
    const result = runGuard(source, scenario);
    assert.match(result.error, /Stop update was not confirmed/);
    assert.equal(result.mutations.length, 0, `${scenario.side}: stale baseline refusal must not write`);
    assert.match(result.prompts[0], new RegExp(scenario.expected_baseline));
    assert.match(result.prompts[0], /no other guard is active/i);
    assert.match(result.prompts[1], new RegExp(scenario.expected_baseline));
    const promptedProposal = result.prompts[1].match(/move it to ([0-9.]+)/);
    assert.ok(promptedProposal, `${scenario.side}: prompt must show the replacement stop`);
    assert.ok(Math.abs(Number(promptedProposal[1]) - scenario.expected_proposal) < 0.001);
    assert.match(result.prompts[1], /exclusive control/i);
    assert.match(result.prompts[1], /If the stop changed or control is shared, answer no/i);
  }

  const noProposal = runGuard(source, {
    side: "long", entry: 100000, mark: 100500, last_stop: 104000, answers: ["n"],
  });
  assert.match(noProposal.error, /startup was not confirmed/);
  assert.equal(noProposal.prompts.length, 1, "startup must be confirmed even when this cycle has no proposal");
  assert.match(noProposal.prompts[0], /104000/);
  assert.match(noProposal.prompts[0], /no other guard is active/i);
  assert.equal(noProposal.tickers, 0);
  assert.equal(noProposal.mutations.length, 0);

  const unknownBaseline = runGuard(source, {
    side: "long", entry: 100000, mark: 100500, last_stop: "None", answers: ["y"],
  });
  assert.match(unknownBaseline.error, /numeric current stop is required/);
  assert.equal(unknownBaseline.prompts.length, 0);
  assert.equal(unknownBaseline.mutations.length, 0);
});

test("Position Guard advances its baseline only after a confirmed set result", () => {
  const source = pythonExample("liquid-position-guard", "SDK call");
  for (const scenario of [
    { side: "long", entry: 100000, mark: 111000, last_stop: 104000, expected: 109335 },
    { side: "short", entry: 110000, mark: 103000, last_stop: 110000, expected: 104545 },
  ]) {
    const result = runGuard(source, { ...scenario, answers: ["y", "y"] });
    assert.equal(result.error, null);
    assert.equal(result.mutations.length, 1);
    assert.ok(Math.abs(result.mutations[0].sl - scenario.expected) < 0.001);
    assert.equal(result.sleep_stops.length, 1);
    assert.ok(Math.abs(result.sleep_stops[0] - scenario.expected) < 0.001);
    assert.ok(Math.abs(result.last_stop - scenario.expected) < 0.001);
  }

  const rejected = runGuard(source, {
    side: "long", entry: 100000, mark: 111000, last_stop: 104000,
    answers: ["y", "y"], status: "rejected",
  });
  assert.match(rejected.error, /Stop update was not confirmed/);
  assert.equal(rejected.mutations.length, 1);
  assert.equal(rejected.last_stop, 104000);
  assert.deepEqual(rejected.sleep_stops, []);

  const unknown = runGuard(source, {
    side: "long", entry: 100000, mark: 111000, last_stop: 104000,
    answers: ["y", "y"], outcome: "timeout",
  });
  assert.match(unknown.error, /synthetic unknown outcome/);
  assert.equal(unknown.mutations.length, 1, "unknown write outcomes stop without retrying");
  assert.deepEqual(unknown.sleep_stops, []);
});

test("Position Guard keeps the confirmed trail distance on both sides without a break-even trigger", () => {
  const source = pythonExample("liquid-position-guard", "SDK call");
  for (const scenario of [
    { side: "long", entry: 100000, mark: 100100, last_stop: 98000, trail: 0.015, expected: 98598.5 },
    { side: "short", entry: 2000, mark: 1990, last_stop: 2100, trail: 0.03, expected: 2049.7 },
  ]) {
    const result = runGuard(source, { ...scenario, answers: ["y", "y"] });
    assert.equal(result.error, null);
    assert.equal(result.mutations.length, 1);
    assert.ok(Math.abs(result.mutations[0].sl - scenario.expected) < 0.001,
      `${scenario.side}: expected ${scenario.expected}, got ${result.mutations[0].sl}`);
  }
});

test("Position Guard keeps the break-even bound when requested and never widens the confirmed stop", () => {
  const source = pythonExample("liquid-position-guard", "SDK call");
  for (const scenario of [
    { side: "long", entry: 100000, mark: 102500, last_stop: 98000, tighter: 101000 },
    { side: "short", entry: 2000, mark: 1950, last_stop: 2100, tighter: 1975 },
  ]) {
    const triggered = runGuard(source, { ...scenario, trail: 0.03, trigger_gain: 0.02, answers: ["y", "y"] });
    assert.equal(triggered.error, null);
    assert.equal(triggered.mutations.length, 1);
    assert.equal(triggered.mutations[0].sl, scenario.entry);

    const belowTrigger = runGuard(source, { ...scenario, trail: 0.03, trigger_gain: 0.04, answers: ["y"] });
    assert.equal(belowTrigger.error, null);
    assert.deepEqual(belowTrigger.mutations, []);

    const tighter = runGuard(source, { ...scenario, trail: 0.03, last_stop: scenario.tighter, answers: ["y"] });
    assert.equal(tighter.error, null);
    assert.deepEqual(tighter.mutations, []);
  }
});

test("positions skill reads the mark from the ticker and states the per-position cost", () => {
  const { body } = load("liquid-positions");
  assert.match(body, /client\.get_positions\(\)[\s\S]*?client\.get_ticker\(p\.symbol\)\.mark_price/);
  assert.match(body, /one `get_ticker` request per open position/);
  assert.match(body, /1 \+ N/);
});

test("no skill contains a key- or secret-looking literal", () => {
  for (const row of rows) {
    const { text } = load(row.slug);
    assert.doesNotMatch(text, /\b(lq|sk)_[A-Za-z0-9]{8,}/, row.slug);
    assert.doesNotMatch(text, /[A-Fa-f0-9]{40,}/, row.slug);
  }
});

test("no skill uses an em dash", () => {
  for (const row of rows) assert.ok(!load(row.slug).text.includes("—"), row.slug);
});

test("every skill defaults to READ, keeps the secret out of chat and claims no unshipped availability", () => {
  for (const row of rows) {
    const { body } = load(row.slug);
    const setup = section(body, "Setup");
    assert.match(setup, /New keys default to READ\. To enable TRADE when creating a key directly, select \*\*Read and trade\*\*\./, row.slug);
    assert.match(setup, /With \*\*Read and trade\*\* selected, \*\*Set up an agent\*\* also asks you to confirm trading access\./, row.slug);
    assert.match(setup, /Never print, log, echo, paste into chat or commit the secret/, row.slug);
    assert.match(setup, /It is shown once; if it was exposed, revoke the key/, row.slug);
    assert.match(setup, /no venue or exchange option, so never ask the user to pick one and never pass one/, row.slug);
    assert.match(setup, /available only where Liquid has enabled them[\s\S]*?tell the user it is unavailable and stop/, row.slug);
    assert.match(setup, /do not describe anything that has not shipped as available/, row.slug);
  }
});

test("READ skills state they only read and never ask for a TRADE key", () => {
  for (const row of rows.filter((r) => r.scope === "READ")) {
    const permissions = section(load(row.slug).body, "Permissions");
    assert.match(permissions, /only reads\. A READ key is enough and is the default/, row.slug);
    assert.match(permissions, /never ask the user to create a TRADE key/, row.slug);
  }
});

test("READ+TRADE skills require a deliberate TRADE key, never self-select it and bar funds actions", () => {
  for (const row of tradeRows) {
    const permissions = section(load(row.slug).body, "Permissions");
    assert.match(permissions, /the user deliberately selected \*\*Read and trade\*\* in Settings/, row.slug);
    assert.match(permissions, /When the user chooses \*\*Set up an agent\*\*, they must also confirm trading access\./, row.slug);
    assert.match(permissions, /never implies TRADE, and you never select or confirm TRADE on the user's behalf/, row.slug);
    assert.match(permissions, /If (?:a call|the cancellation) raises `InsufficientScopeError` \(code `INSUFFICIENT_SCOPE`\), stop and tell the user a TRADE key is needed/, row.slug);
    assert.match(permissions, /For any other `ForbiddenError`, show its `code` and message and stop[^.]*without suggesting a new key/, row.slug);
    assert.match(permissions, /never attempt deposits, withdrawals, transfers or payment actions/, row.slug);
  }
});

test("READ+TRADE skills scope each confirmation, never pick a venue and never retry mutations automatically", () => {
  for (const row of tradeRows) {
    const { body } = load(row.slug);
    assert.match(body, /A confirmation covers only the exact call restated/, row.slug);
    assert.match(body, /Never choose or pass a venue or exchange/, row.slug);
    assert.match(body, /Never retry automatically, in a loop or by raising `max_retries` above 0/, row.slug);
    assert.match(section(body, "Setup"), /max_retries=0/, row.slug);
    assert.doesNotMatch(body, /max_retries=[1-9]/, row.slug);
  }
});

test("Markets treats the exchange field as informational", () => {
  assert.match(load("liquid-markets").body, /`exchange` field is informational: never use it to choose or request where an order executes/);
});

test("Permissions disclose the wider TRADE reach and keep each skill to its own calls", () => {
  for (const row of rows) {
    const { body } = load(row.slug);
    const permissions = section(body, "Permissions");
    assert.doesNotMatch(body, /orders and positions only/, row.slug);
    assert.match(permissions, /This skill uses only `client\./, row.slug);
    assert.match(permissions, /never call anything else with it/i, row.slug);
    if (row.scope === "READ+TRADE") {
      assert.match(permissions, /A TRADE key also reaches Copy, Convert, Earn, options, spot and prediction routes/, row.slug);
    } else {
      assert.match(permissions, /A READ key reaches more read routes and can record tool calls/, row.slug);
    }
  }
});

test("a failed stop update is reported as unknown and possibly unprotected, never as the old stop", () => {
  for (const slug of ["liquid-position-guard", "liquid-tp-sl"]) {
    const { body } = load(slug);
    assert.doesNotMatch(body, /may still be at the old level/, slug);
    assert.match(body, /stop is in an unknown state/, slug);
    assert.match(body, /previous stop may already be cancelled|old stop may already be cancelled/, slug);
    assert.match(body, /unprotected/, slug);
    assert.match(body, /check (?:it|the stop) in the Liquid app now/, slug);
  }
});

test("READ+TRADE skills treat every exception, malformed success and 504 outcome as unknown", () => {
  for (const row of tradeRows) {
    const { body } = load(row.slug);
    assert.match(body, /any other exception raised by the call, a malformed success, an uncertain status or any 5xx response/, row.slug);
    assert.match(body, /`504` with `UNKNOWN_OUTCOME` means an ambiguous perpetual write and any other `504` with `TIMEOUT` is also an unknown outcome/, row.slug);
  }
});
