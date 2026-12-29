# imessage-confirm-mcp

A local MCP server for macOS Messages where an agent can read and search your chats, but can only send what you previewed and confirmed.

[![npm version](https://img.shields.io/npm/v/imessage-confirm-mcp)](https://www.npmjs.com/package/imessage-confirm-mcp)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/sblattj/imessage-confirm-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/sblattj/imessage-confirm-mcp/actions/workflows/ci.yml)

Eight tools over stdio: look up contacts, list and read chats, search messages, send texts and files in two steps, and check delivery status. Runs on Bun, macOS only.

## Why this one

| | imessage-confirm-mcp | [mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp) | Official `imessage` plugin (claude-plugins-official) |
|---|---|---|---|
| Send confirmation | Always two steps: `prepare_send_*` returns a preview and `previewId`; `send_prepared` needs `confirm: true`. No single-call send exists. | Optional `confirm` argument, default false, via MCP elicitation. No server setting forces it. `tool_schedule_message` sends without confirmation. | `reply` sends immediately and appends "Sent by Claude" by default. |
| What the confirm covers | The id is bound to the resolved target and the exact text or file sha256; single use, 10 minute TTL. | Not bound to a stored preview. | n/a |
| Reading the live `chat.db` | Never opened; reads a private copy. Launchd copy fallback when Full Disk Access is missing. | Opens the live file with `?mode=ro`. No TCC fallback. | Not compared. |
| Contact resolution, search, status | `resolve_contact`, `search_messages`, `message_status` | Yes, plus attachment content search, scheduling and contact creation | Inbound channel bridge. `chat_messages` covers allowlisted chats. No contact resolve, search or status tool. |
| Language | Bun / TypeScript | Python | Plugin |

Fair notes: mac_messages_mcp does more than this server (attachment content search, scheduled messages, creating contacts), and is Python. The official plugin is built for a different job: pushing inbound messages into a Claude session, which this server does not do. If you want a send tool that cannot fire without a preview you have seen, that is the gap this one fills.

## Quickstart

```bash
bunx imessage-confirm-mcp
```

Claude Code:

```bash
claude mcp add imessage -s user -- bunx imessage-confirm-mcp
```

Other MCP clients (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "imessage": {
      "command": "bunx",
      "args": ["imessage-confirm-mcp"]
    }
  }
}
```

Requires Bun 1.2 or newer. The code uses `bun:sqlite` and other Bun APIs, so there is no Node build.

The package runs as one bundled file (`dist/index.js`) plus `scripts/`. From a clone, build it and point your client at it:

```bash
bun install && bun run build
claude mcp add imessage -s user -- bun "$PWD/dist/index.js"
```

## Permissions

- **Full Disk Access** for the app that hosts the server (your terminal, or the MCP client). Without it, the server falls back to copying the databases through a one-shot `launchctl submit` job that runs `bun` directly. In that case the `bun` binary the job runs needs Full Disk Access instead of the host app.
- **Automation** for Messages: macOS asks the first time a send runs.
- **Contacts** are read from the AddressBook stores on disk (same Full Disk Access). Only the `"me"` lookup runs AppleScript against Contacts, which triggers its own Automation prompt.

## Tools

| Tool | What it does |
|---|---|
| `resolve_contact` | Contacts lookup by name (all words must match). Each card comes back **separately** with labeled handles and their existing chat ids. `"me"` returns your own card. |
| `list_chats` | Recent chats, newest first: chat id (a send target), group flag, participants with names, last-message preview. `limit` (200 max), `since`. |
| `read_chat` | Messages of one chat id, or of a person's handle (all their 1:1 chats merged). `limit` (200 max), `since`, `before`, `maxChars`, `includeReactions`. Attachments are **metadata only**. Messages in Recently Deleted are included, flagged `recentlyDeleted: true`. |
| `search_messages` | Case-insensitive search over decoded bodies, newest first. Bounded by `since` (default 365d), `limit` (100 max) and `scanLimit` (200k rows max). `windowFullySearched:false` means an empty result is not proof of absence. Includes Recently Deleted messages (a verification code that Clean Up Automatically removed after AutoFill), flagged `recentlyDeleted: true`. |
| `prepare_send_text` | Step 1: resolve the exact recipient, return a preview (handle, name, route, exact text, warnings) and a `previewId`. Sends nothing. |
| `prepare_send_file` | Step 1 for an image/file: same, plus file size and sha256. |
| `send_prepared` | Step 2: `{previewId, confirm: true}` sends exactly the preview, once. Expires after 10 min. `dryRun` supported. |
| `message_status` | Delivery status by `previewId`, message `guid`, or `chat` + `since`: verdict delivered / sent / pending / failed, plus `error`, `is_sent`, `is_delivered`, `service`, attachment `transfer_state`. |

`since`/`before` accept ISO 8601 or a duration (`90m`, `48h`, `7d`, `2w`).

Example target handles are `+15550100001` or `alex@example.com`. A name is never a send target: call `resolve_contact` first, so the preview shows the exact handle.

## Safety

- **Sends are two-step.** The `previewId` is bound to the resolved target and the exact text (or the file's sha256, re-checked at send), and is single-use with a TTL. `confirm` must be literally `true`.
- **Names are not targets.** `to` must be a +E164 phone, an email, or a chat id.
- **"Accepted by Messages" is not delivery.** AppleScript `send` cannot fail visibly; check `message_status`.
- **Reads never touch the live database.** `chat.db` (+ `-wal`, `-shm`) and the AddressBook stores are copied into a private `0700` temp dir and opened read-only with `query_only`. Copies are deleted on exit, and stale ones from dead processes are swept at startup. (`immutable=1` is not used: it ignores the WAL and hides the newest messages.)
- **TCC.** If the host process lacks Full Disk Access (EPERM), the copy runs as a one-shot `launchctl submit` job that execs `bun` directly (no shell wrapper), then the job is removed.
- **Optional allowlist.** `IMESSAGE_MCP_ALLOWED_RECIPIENTS` restricts both prepare and send.
- **Logs** go to stderr and carry ids and counts only.

### Environment

| Variable | Effect |
|---|---|
| `IMESSAGE_MCP_DRY_RUN=1` | `send_prepared` never runs AppleScript. |
| `IMESSAGE_MCP_NO_SEND=1` | Read-only server: send tools are not registered. |
| `IMESSAGE_MCP_ALLOWED_RECIPIENTS` | Comma-separated handles / chat ids; anything else is refused. |
| `IMESSAGE_MCP_FORCE_LAUNCHD=1` | Always copy via the launchd helper. |
| `IMESSAGE_DB`, `IMESSAGE_ADDRESSBOOK_DIR` | Override store paths (tests use these). |
| `IMESSAGE_MCP_QUIET=1` | No stderr logging. |

## Test

```bash
bun install
bun run test        # unit tests + stdio end-to-end test of the bundled file on synthetic fixture DBs
bun run smoke:live  # read-only smoke test on your real chat.db: counts and PASS/FAIL only (from a clone)
```

The tests never send: a preload guard throws if `osascript` is spawned, and the stdio test puts a fake `osascript` first on `PATH` and asserts it was never reached (with a control that proves the trap fires).

## Design notes

- Routing: a handle with an existing `any;-;<handle>` chat is sent through that chat, so RCS/SMS contacts keep their service. Forcing iMessage there stores an error while `send` still returns.
- Files are copied under `~/Library/Messages/Attachments/agent-send/` before sending, because Messages cannot read files outside its own folder. The copy is hashed against the preview.
- Trailing newlines are stripped from text, and the text is passed to AppleScript through a private temp file, not a command line.
- Recent macOS stores many message bodies only in the `attributedBody` typedstream blob, so the decoder reads its length prefix and search runs over decoded text rather than SQL `LIKE`.

## License

MIT
