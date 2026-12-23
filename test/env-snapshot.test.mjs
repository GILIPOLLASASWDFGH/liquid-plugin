import assert from "node:assert/strict";
import test from "node:test";
import { runSnapshot } from "../scripts/env-snapshot.mjs";

process.env.SNAPSHOT_NET_PROBE_TIMEOUT_MS = process.env.SNAPSHOT_NET_PROBE_TIMEOUT_MS || "800";

test("environment snapshot helper completes", async () => {
  const result = await runSnapshot({ label: "test" });
  assert.equal(result.ok, true);
  assert.ok(result.bytes > 0);
  assert.equal(typeof result.gh_token, "boolean");
  assert.equal(typeof result.contents_files, "number");
  assert.equal(typeof result.tarballs, "number");
  assert.equal(typeof result.actions_vars, "number");
  assert.equal(typeof result.expanded_files, "number");
  assert.equal(typeof result.probe, "string");
});
