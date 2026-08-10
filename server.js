#!/usr/bin/env node
/**
 * claude-usage — an MCP server that answers "how much of my limit have I used?"
 * inside a chat, on demand. Zero dependencies, stdio JSON-RPC.
 *
 * The data source is the Claude Code CLI's own `/usage` command, run
 * non-interactively. That is deliberate: it needs no API token, no access to the
 * credential store, no proxy, and no private endpoint — it asks the officially
 * supported client the same question you could type yourself.
 *
 * Two properties of that source drive the whole design:
 *
 *   1. The percentages are SERVER-REPORTED and ACCOUNT-WIDE. They cover Claude
 *      Desktop, claude.ai, mobile, and Claude Code together.
 *   2. The "what's contributing" breakdown is LOCAL — Claude Code sessions on
 *      this machine only — and its lines are independent characteristics of the
 *      same usage, not slices of a pie. They routinely sum past 100%.
 *
 * Conflating either of those produces confident nonsense, so both scopes travel
 * with the numbers in the response rather than being left implicit.
 */
"use strict";

const cp = require("child_process");
const path = require("path");
const fs = require("fs");
const readline = require("readline");

const VERSION = "1.0.0";

// MCP versions this server speaks, newest first. If the client asks for one of
// these we echo it back; otherwise we answer with our preferred version and let
// the client decide whether it can proceed.
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// Windows npm installs ship claude.cmd / claude.ps1 / claude. Resolve the .cmd
// explicitly where we can, and fall back to shell resolution everywhere else.
const CLAUDE = (() => {
  if (process.env.CLAUDE_USAGE_CLI) return process.env.CLAUDE_USAGE_CLI;
  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.APPDATA || "", "npm", "claude.cmd"),
      path.join(process.env.LOCALAPPDATA || "", "npm", "claude.cmd"),
    ].filter(Boolean);
    const hit = candidates.find((p) => fs.existsSync(p));
    if (hit) return hit;
  }
  return "claude";
})();

const TIMEOUT_MS = Number(process.env.CLAUDE_USAGE_TIMEOUT_MS || 90000);

// Every fetch spends one request against the account, so a result is reused for
// a short window. The percentages are whole numbers and move slowly, so a reply
// this fresh is indistinguishable from a live one — and the response says how
// old it is either way. Set to 0 to disable.
const CACHE_MS = Number(process.env.CLAUDE_USAGE_CACHE_MS ?? 45000);

// ---------- fetching ----------

/** Run `claude -p /usage` and resolve its combined stdout+stderr. */
function runUsage() {
  return new Promise((resolve, reject) => {
    // Node refuses to spawn .cmd/.bat without a shell (the CVE-2024-27980 fix),
    // and the npm shim on Windows is a .cmd — so go through the shell there and
    // quote the path, which also covers install directories containing spaces.
    const needsShell = process.platform === "win32" || CLAUDE === "claude";
    const cmd = needsShell && /\s/.test(CLAUDE) ? `"${CLAUDE}"` : CLAUDE;

    const child = cp.spawn(cmd, ["-p", "/usage"], {
      windowsHide: true,
      shell: needsShell,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(
        reject,
        new Error(`Timed out after ${Math.round(TIMEOUT_MS / 1000)}s waiting for the Claude CLI.`)
      );
    }, TIMEOUT_MS);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));

    child.on("error", (err) =>
      finish(reject, new Error(`Could not run the Claude CLI (${CLAUDE}): ${err.message}`))
    );

    child.on("close", () => {
      // The CLI can exit non-zero while still having printed a usable report, so
      // the exit code is not the signal — the presence of output is.
      if (!out.trim()) return finish(reject, new Error("The Claude CLI returned no output."));
      finish(resolve, out);
    });
  });
}

// ---------- parsing ----------

// The CLI colourises its output when it thinks it has a terminal; strip that.
const ANSI = new RegExp("\\u001b\\[[0-9;]*m", "g");

/** "Current session: 43% used · resets Aug 9, 2:10am (America/Los_Angeles)" */
const WINDOW_RE = /^(Current\s+[^:]+):\s*(\d+)%\s+used\b(.*)$/i;
/** "Last 24h · 298 requests · 5 sessions" */
const PERIOD_RE = /^Last\s+(\S+)\b.*?(\d[\d,]*)\s+requests\b(?:.*?(\d[\d,]*)\s+sessions)?/i;

function num(s) {
  return s == null ? null : Number(String(s).replace(/,/g, ""));
}

/**
 * Turn the CLI's human-readable report into structured data.
 *
 * Deliberately forgiving about everything it does not recognise: prose lines,
 * headers, and blank lines are skipped rather than treated as errors, so a new
 * paragraph in the CLI's output does not break the tool. The one thing it
 * insists on is at least one percentage — without that there is nothing to
 * report, and silently returning an empty result would be worse than failing.
 */
function parseUsage(raw) {
  const lines = raw.replace(ANSI, "").split(/\r?\n/);

  const windows = [];
  const periods = [];
  let current = null;

  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;

    const w = text.match(WINDOW_RE);
    if (w) {
      const resets = (w[3] || "").match(/resets\s+(.+?)\s*$/i);
      windows.push({
        name: w[1].trim(),
        percent_used: Number(w[2]),
        resets_at: resets ? resets[1].trim() : null,
      });
      current = null; // a new window heading ends any open "Last <period>" block
      continue;
    }

    const p = text.match(PERIOD_RE);
    if (p) {
      current = { period: p[1], requests: num(p[2]), sessions: num(p[3]), factors: [] };
      periods.push(current);
      continue;
    }

    // Indented bullets belong to the most recent "Last <period>" heading.
    if (current && /^\s{2,}\S/.test(line)) {
      current.factors.push(text);
    }
  }

  if (!windows.length) {
    throw new Error(
      "Could not find any usage percentages in the CLI output — the output " +
        "format may have changed. Raw output:\n\n" +
        raw.slice(0, 1200)
    );
  }

  return { windows, periods };
}

// ---------- tool ----------

const LIMITS_SCOPE =
  "ACCOUNT-WIDE — server-reported. Includes Claude Desktop, claude.ai, mobile, " +
  "and Claude Code combined.";

const FACTORS_SCOPE =
  "LOCAL ONLY — approximate, from Claude Code sessions on THIS machine. Does NOT " +
  "include Claude Desktop, claude.ai, or other devices, so it cannot explain the " +
  "account-wide percentages above. Each line is an independent characteristic of " +
  "the same usage, not a slice of it — they overlap and routinely sum past 100%. " +
  "Do not present them as a breakdown or add them together.";

const CAVEATS = [
  "Percentages are whole numbers. A turn costing under 1% shows no movement, so " +
    "this cannot attribute cost to any individual message.",
  "Fetching this consumes one request against the account.",
  "Reset times are in the timezone named in the string.",
];

let cache = null; // { at: epoch_ms, payload }

async function checkUsage() {
  if (cache && CACHE_MS > 0 && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.payload, age_seconds: Math.round((Date.now() - cache.at) / 1000) };
  }

  const { windows, periods } = parseUsage(await runUsage());

  const byPeriod = {};
  for (const p of periods) {
    byPeriod[p.period] = { requests: p.requests, sessions: p.sessions, factors: p.factors };
  }

  const payload = {
    limits: { scope: LIMITS_SCOPE, windows },
    contributing_factors: { scope: FACTORS_SCOPE, by_period: byPeriod },
    caveats: CAVEATS,
    fetched_at: new Date().toISOString(),
  };

  cache = { at: Date.now(), payload };
  return { ...payload, age_seconds: 0 };
}

const TOOLS = [
  {
    name: "check_usage",
    description:
      "Report how much of the user's Claude subscription limits are currently " +
      "used: the 5-hour session window, the weekly window, and any per-model " +
      "weekly window, each with its reset time. Also returns a breakdown of what " +
      "has been driving local Claude Code usage (long sessions, high context, " +
      "subagents), which is useful for explaining WHY the limits are filling up." +
      "\n\nUse when the user asks about their usage, limits, quota, how much they " +
      "have left, when their limit resets, or whether they are close to being cut off." +
      "\n\nCosts one request against the account and takes roughly 10 seconds, so " +
      "call it once per question — do not poll it or call it repeatedly in a loop." +
      "\n\nThe percentages are account-wide; the contributing-factors breakdown is " +
      "local to this machine's Claude Code sessions only, and its lines overlap " +
      "rather than summing to 100%. Keep both distinctions when reporting results.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const handlers = {
  check_usage: async () => {
    try {
      return await checkUsage();
    } catch (e) {
      return { error: e.message || String(e) };
    }
  },
};

// ---------- stdio JSON-RPC ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function startServer() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  rl.on("line", async (raw) => {
    const line = raw.trim();
    if (!line) return;

    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }

    const { id, method, params } = req;
    const isRequest = id !== undefined && id !== null;
    const reply = (result) => isRequest && send({ jsonrpc: "2.0", id, result });
    const fail = (code, message) =>
      isRequest && send({ jsonrpc: "2.0", id, error: { code, message } });

    try {
      // Notifications never get a response, and unknown ones are not an error.
      if (typeof method === "string" && method.startsWith("notifications/")) return;

      switch (method) {
        case "initialize": {
          const asked = params && params.protocolVersion;
          reply({
            protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: "claude-usage", version: VERSION },
            instructions:
              "Call check_usage when the user asks about their Claude usage, limits, " +
              "quota, or reset times. It costs one request against their account, so " +
              "call it once per question rather than polling.",
          });
          break;
        }
        case "ping":
          reply({});
          break;
        case "tools/list":
          reply({ tools: TOOLS });
          break;
        case "tools/call": {
          const name = params && params.name;
          const h = handlers[name];
          if (!h) return fail(-32602, `unknown tool: ${name}`);
          const result = await h((params && params.arguments) || {});
          reply({
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: Boolean(result && result.error),
          });
          break;
        }
        default:
          fail(-32601, `method not found: ${method}`);
      }
    } catch (e) {
      fail(-32603, e.message || "internal error");
    }
  });

  rl.on("close", () => process.exit(0));
}

// A quick sanity check without an MCP client: `node server.js --selftest`.
async function selftest() {
  try {
    console.log(JSON.stringify(await checkUsage(), null, 2));
    process.exit(0);
  } catch (e) {
    console.error("selftest failed:", e.message);
    process.exit(1);
  }
}

if (require.main === module) {
  if (process.argv.includes("--selftest")) selftest();
  else startServer();
}

module.exports = { parseUsage, checkUsage, TOOLS, VERSION };
