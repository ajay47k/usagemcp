"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { parseUsage } = require("../server.js");

const REPORT = fs.readFileSync(
  path.join(__dirname, "fixtures", "usage-report.txt"),
  "utf8"
);

const ESC = String.fromCharCode(27);

test("reads every limit window, including the per-model one", () => {
  const { windows } = parseUsage(REPORT);

  assert.deepStrictEqual(
    windows.map((w) => w.name),
    ["Current session", "Current week (all models)", "Current week (Opus)"]
  );
  assert.deepStrictEqual(
    windows.map((w) => w.percent_used),
    [43, 61, 12]
  );
  assert.strictEqual(windows[0].resets_at, "Aug 9, 2:10am (America/Los_Angeles)");
});

test("reads each period's request and session counts, commas included", () => {
  const { periods } = parseUsage(REPORT);

  assert.strictEqual(periods.length, 2);
  assert.deepStrictEqual(
    periods.map((p) => [p.period, p.requests, p.sessions]),
    [
      ["24h", 298, 5],
      ["7d", 1200, 20],
    ]
  );
});

test("attaches indented bullets to the period above them", () => {
  const { periods } = parseUsage(REPORT);

  assert.strictEqual(periods[0].factors.length, 4);
  assert.strictEqual(
    periods[0].factors[0],
    "90% of your usage came from subagent-heavy sessions"
  );
  assert.strictEqual(periods[1].factors.length, 3);
  assert.ok(periods[1].factors.some((f) => f.startsWith("Top skills:")));
});

test("ignores prose, headers, and blank lines rather than failing on them", () => {
  const { windows, periods } = parseUsage(REPORT);

  const all = [...periods.flatMap((p) => p.factors)];
  assert.ok(!all.some((f) => f.startsWith("Approximate, based on")));
  assert.ok(!all.some((f) => f.startsWith("What's contributing")));
  assert.strictEqual(windows.length + periods.length, 5);
});

test("strips ANSI colour codes the CLI emits when it thinks it has a terminal", () => {
  const coloured = `${ESC}[1mCurrent session${ESC}[0m: 7% used · resets Aug 9, 2:10am`;
  const { windows } = parseUsage(coloured);

  assert.strictEqual(windows[0].name, "Current session");
  assert.strictEqual(windows[0].percent_used, 7);
  assert.strictEqual(windows[0].resets_at, "Aug 9, 2:10am");
});

test("tolerates a window line with no reset time", () => {
  const { windows } = parseUsage("Current session: 3% used");

  assert.strictEqual(windows[0].percent_used, 3);
  assert.strictEqual(windows[0].resets_at, null);
});

test("tolerates a period line with no session count", () => {
  const { periods } = parseUsage(
    "Current session: 3% used\nLast 24h · 12 requests\n  50% of your usage was at >150k context"
  );

  assert.strictEqual(periods[0].requests, 12);
  assert.strictEqual(periods[0].sessions, null);
  assert.strictEqual(periods[0].factors.length, 1);
});

test("a new window heading closes the previous period block", () => {
  // Guards against bullets from an earlier report bleeding into a later period
  // if the CLI ever interleaves the two sections.
  const { periods } = parseUsage(
    [
      "Current session: 3% used",
      "Last 24h · 12 requests · 1 sessions",
      "  50% of your usage was at >150k context",
      "Current week (all models): 9% used",
      "  this stray line belongs to nothing",
    ].join("\n")
  );

  assert.strictEqual(periods[0].factors.length, 1);
});

test("fails loudly, with the raw output, when no percentage is found", () => {
  assert.throws(
    () => parseUsage("Login required. Run `claude login` to continue."),
    (err) => {
      assert.match(err.message, /format may have changed/);
      assert.match(err.message, /Login required/); // raw output is included for debugging
      return true;
    }
  );
});
