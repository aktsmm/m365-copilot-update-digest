import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { startupFailureLines, summarizeStartupFailures } from "../scripts/lib/startup-failures.mjs";

test("every workflow that uses pull_request_target is allowed by config/actions-policy.json", () => {
  const policy = JSON.parse(fs.readFileSync("config/actions-policy.json", "utf8"));
  const allowed = policy.conditions.workflow_path.include.slice().sort();
  const used = fs
    .readdirSync(".github/workflows")
    .filter((name) => name.endsWith(".yml") && /^\s*pull_request_target:/m.test(fs.readFileSync(`.github/workflows/${name}`, "utf8")))
    .map((name) => `.github/workflows/${name}`)
    .sort();
  assert.deepEqual(allowed, used);
  assert.deepEqual(policy.rules[0].parameters.allowed_events, ["pull_request_target"]);
});

test("startup failures in the window are summarized and hint at the pull_request_target block", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const runs = [
    { name: "Validate generated PR", event: "pull_request_target", conclusion: "startup_failure", createdAt: "2026-12-06T20:36:48Z" },
    { name: "Validate generated PR", event: "pull_request_target", conclusion: "startup_failure", createdAt: "2026-12-06T20:31:41Z" },
    { name: "Validate generated PR", event: "pull_request_target", conclusion: "startup_failure", createdAt: "2026-11-01T00:00:00Z" },
    { name: "Deploy GitHub Pages", event: "workflow_dispatch", conclusion: "failure", createdAt: "2026-12-06T07:31:32Z" },
  ];
  const summary = summarizeStartupFailures(runs, { now });
  assert.equal(summary.length, 1);
  assert.equal(summary[0].count, 2);
  const text = startupFailureLines(summary).join("\n");
  assert.match(text, /Validate generated PR: 2 回/);
  assert.match(text, /actions-policy\.json/);
  assert.deepEqual(startupFailureLines(summarizeStartupFailures([], { now })), []);
});
