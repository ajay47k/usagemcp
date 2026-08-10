# usagemcp

An MCP server that answers **"how much of my Claude limit have I used?"** without
leaving the conversation.

Ask in plain language — *"am I close to my limit?"* — and Claude reports the 5-hour
session window, the weekly window, any per-model window, when each one resets, and
what has been driving the consumption.

Zero dependencies. One file. No API key, no proxy, no credential-store access.

## Why

The usage numbers already exist; they are just somewhere you are not. Checking them
means leaving what you are doing, and the answer is a bare percentage — it tells you
*that* you are at 61%, never *why*.

Putting it behind MCP fixes both. It is one question in the chat you are already in,
and Claude can read the numbers rather than just print them: *"you're burning through
the weekly window because almost everything you ran this week was a long, subagent-heavy
session at high context."* A progress bar cannot say that.

It is deliberately **user-invoked rather than a background poller**. Every check costs
one request against your account, so anything polling on a timer would quietly become
the biggest consumer of the thing it claims to measure.

## How it gets the numbers

It shells out to the Claude Code CLI's own `/usage` command and parses the report:

```
node server.js  ──spawns──▶  claude -p /usage  ──▶  parsed into JSON  ──▶  Claude
```

That is the whole mechanism, and it is the point. There is no reverse-engineered
endpoint, no intercepted traffic, and no token to store — it asks the officially
supported client exactly the question you could type yourself, and reads the answer.

## Requirements

- [Claude Code](https://claude.com/claude-code) installed and logged in
- A Claude **subscription** (Pro/Max). `/usage` reports subscription limits; there is
  nothing for it to report on API-key billing.
- Node 18 or newer

## Install

```bash
git clone https://github.com/ajay47k/usagemcp.git
cd usagemcp
npm test          # optional — 17 tests, no network, no requests spent
```

Then register it with your Claude client.

**Claude Code**

```bash
claude mcp add --scope user claude-usage -- node /path/to/usagemcp/server.js
```

**Claude Desktop** — edit `claude_desktop_config.json`
(`%APPDATA%\Claude\` on Windows, `~/Library/Application Support/Claude/` on macOS):

```json
{
  "mcpServers": {
    "claude-usage": {
      "command": "node",
      "args": ["C:\\Tools\\usagemcp\\server.js"]
    }
  }
}
```

Restart the client afterwards. Verify it without any MCP client at all:

```bash
node server.js --selftest    # prints the parsed JSON; spends one request
```

## Usage

Just ask:

- *"how much of my usage limit is left?"*
- *"when does my weekly limit reset?"*
- *"why am I burning through my limit so fast?"*
- *"am I about to get cut off?"*

### The tool

| Tool | Arguments | Purpose |
|---|---|---|
| `check_usage` | none | Returns every limit window with its percentage and reset time, plus what has been driving local Claude Code usage. |

### What comes back

```json
{
  "limits": {
    "scope": "ACCOUNT-WIDE — server-reported. Includes Claude Desktop, claude.ai, mobile, and Claude Code combined.",
    "windows": [
      { "name": "Current session",            "percent_used": 43, "resets_at": "Aug 9, 2:10am (America/Los_Angeles)" },
      { "name": "Current week (all models)",  "percent_used": 61, "resets_at": "Aug 16, 1pm (America/Los_Angeles)" },
      { "name": "Current week (Opus)",        "percent_used": 12, "resets_at": "Aug 16, 1pm (America/Los_Angeles)" }
    ]
  },
  "contributing_factors": {
    "scope": "LOCAL ONLY — approximate, from Claude Code sessions on THIS machine ...",
    "by_period": {
      "24h": {
        "requests": 298,
        "sessions": 5,
        "factors": [
          "90% of your usage came from subagent-heavy sessions",
          "75% of your usage came from sessions active for 8+ hours",
          "25% of your usage was at >150k context"
        ]
      }
    }
  },
  "caveats": ["..."],
  "fetched_at": "2026-08-10T18:22:04.913Z",
  "age_seconds": 0
}
```

## Two distinctions the response refuses to blur

Both scopes are carried in the payload rather than left implicit, because a model that
loses either one will produce a confident, wrong explanation.

**The percentages are account-wide; the factors are local.** The windows are
server-reported and cover Claude Desktop, claude.ai, mobile, and Claude Code together.
The contributing-factors breakdown only knows about Claude Code sessions on *this
machine*. If most of your usage came from claude.ai, the factors cannot explain your
percentages — and must not be offered as the reason for them.

**The factors overlap; they are not a breakdown.** Each line is an independent
characteristic of the same usage, so a single expensive session can be counted under
"subagent-heavy" *and* "8+ hours" *and* ">150k context". They routinely sum past 100%.
They are not slices of a pie and must never be added together.

## Limits of what this can tell you

- **Percentages are whole numbers.** A turn costing under 1% moves nothing, so this
  cannot attribute cost to an individual message. It answers "how much is left",
  never "what did that reply cost me".
- **Checking costs one request.** Ask when you want to know; do not put it in a loop.
- **The factors are approximate**, by the CLI's own description.
- **It parses human-readable output**, which Anthropic can change at any time. When
  the format shifts, the parser fails loudly with the raw output attached rather than
  inventing numbers — a wrong usage figure is worse than no usage figure.

To keep repeated questions in one conversation from spending a request each, a result
is reused for 45 seconds. Every response reports its own `age_seconds`, so a reused
answer is never passed off as a live one.

## Configuration

All optional.

| Variable | Default | Purpose |
|---|---|---|
| `CLAUDE_USAGE_CLI` | auto-detected | Path to the `claude` executable, if it is somewhere unusual. |
| `CLAUDE_USAGE_TIMEOUT_MS` | `90000` | How long to wait for the CLI before giving up. |
| `CLAUDE_USAGE_CACHE_MS` | `45000` | How long a result may be reused. `0` disables reuse. |

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Could not run the Claude CLI` | Not on `PATH`. Point `CLAUDE_USAGE_CLI` at the executable — on Windows, usually `%APPDATA%\npm\claude.cmd`. |
| `Could not find any usage percentages` | Usually a logged-out CLI (the raw output is included in the error and will say so). Otherwise the report format has changed. |
| `Timed out waiting for the Claude CLI` | A cold CLI start can be slow; raise `CLAUDE_USAGE_TIMEOUT_MS`. |
| Tool never appears in the client | The client was not restarted, or the path in the config is not absolute. |

## Security

- Runs over **stdio only** and opens no network connections of its own.
- Handles **no credentials**. It never reads the credential store, never sees a token,
  and cannot authenticate as you — it can only run a command you could run yourself.
- Runs exactly one fixed command, `claude -p /usage`, with no arguments taken from tool
  input. `check_usage` accepts no parameters, so there is nothing for a prompt injection
  to steer.
- Reads no files and writes none. The one cached result lives in memory and dies with
  the process.

## Development

```bash
npm test    # 17 tests: parser against fixtures, plus the server driven over real stdio
```

Tests spawn the real server but point `CLAUDE_USAGE_CLI` at a command that does not
exist, so the suite never spends a request or touches an account.

## License

MIT — see [LICENSE](LICENSE). No third-party dependencies.

---

*Unofficial and not affiliated with Anthropic. It reads the output of a tool Anthropic
ships; it is not one.*
