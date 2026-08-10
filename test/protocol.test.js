"use strict";

const test = require("node:test");
const assert = require("node:assert");
const cp = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");

const SERVER = path.join(__dirname, "..", "server.js");

/**
 * Start the server, send it a list of JSON-RPC messages, and collect the
 * replies. `expected` is how many responses to wait for — notifications produce
 * none, so it is not simply the number of messages sent.
 *
 * CLAUDE_USAGE_CLI points at a command that does not exist, so no test here ever
 * spends a real request against anyone's account.
 */
function talk(messages, expected, env = {}) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [SERVER], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CLAUDE_USAGE_CLI: "usagemcp-no-such-command",
        CLAUDE_USAGE_TIMEOUT_MS: "10000",
        ...env,
      },
    });

    const replies = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out with ${replies.length}/${expected} replies`));
    }, 30000);

    const rl = readline.createInterface({ input: child.stdout, terminal: false });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      replies.push(JSON.parse(line));
      if (replies.length >= expected) {
        clearTimeout(timer);
        child.stdin.end();
        child.kill();
        resolve(replies);
      }
    });

    child.on("error", reject);
    // A plain string is written through untouched, so a test can send input that
    // is not valid JSON at all.
    for (const m of messages) {
      child.stdin.write((typeof m === "string" ? m : JSON.stringify(m)) + "\n");
    }
  });
}

test("initialize echoes a protocol version it supports", async () => {
  const [res] = await talk(
    [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }],
    1
  );

  assert.strictEqual(res.id, 1);
  assert.strictEqual(res.result.protocolVersion, "2024-11-05");
  assert.strictEqual(res.result.serverInfo.name, "claude-usage");
  assert.deepStrictEqual(res.result.capabilities, { tools: {} });
});

test("initialize answers with its own version when the client asks for an unknown one", async () => {
  const [res] = await talk(
    [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }],
    1
  );

  assert.strictEqual(res.result.protocolVersion, "2025-06-18");
});

test("tools/list advertises check_usage with an empty input schema", async () => {
  const [res] = await talk([{ jsonrpc: "2.0", id: 2, method: "tools/list" }], 1);

  assert.strictEqual(res.result.tools.length, 1);
  assert.strictEqual(res.result.tools[0].name, "check_usage");
  assert.strictEqual(res.result.tools[0].inputSchema.type, "object");
  assert.match(res.result.tools[0].description, /account-wide/i);
});

test("notifications get no reply, and do not stall the requests behind them", async () => {
  const [res] = await talk(
    [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "notifications/something/unheard/of" },
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ],
    1
  );

  assert.strictEqual(res.id, 3);
  assert.deepStrictEqual(res.result, {});
});

test("an unknown method is a JSON-RPC error, not a crash", async () => {
  const [res] = await talk([{ jsonrpc: "2.0", id: 4, method: "resources/list" }], 1);

  assert.strictEqual(res.error.code, -32601);
  assert.match(res.error.message, /method not found/);
});

test("unparseable input gets a parse error and the server keeps running", async () => {
  const replies = await talk(["{not json", { jsonrpc: "2.0", id: 5, method: "ping" }], 2);

  assert.strictEqual(replies[0].error.code, -32700);
  assert.strictEqual(replies[1].id, 5);
});

test("an unknown tool name is rejected", async () => {
  const [res] = await talk(
    [{ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope", arguments: {} } }],
    1
  );

  assert.strictEqual(res.error.code, -32602);
});

test("a failing CLI surfaces as an isError result, not a protocol error", async () => {
  // The model should see a readable explanation it can relay, and the session
  // should survive — an unreachable CLI is a bad afternoon, not a broken server.
  const [res] = await talk(
    [{ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "check_usage" } }],
    1
  );

  assert.strictEqual(res.result.isError, true);
  assert.strictEqual(res.result.content[0].type, "text");
  assert.ok(JSON.parse(res.result.content[0].text).error);
});
