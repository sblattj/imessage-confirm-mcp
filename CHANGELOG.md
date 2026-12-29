# Changelog

## 0.1.3

- The package ships the server as one bundled file (`dist/index.js`) plus `scripts/`, with no runtime dependencies to install. Idle memory is lower. From a clone, `bun run build` makes the file; `bun src/index.ts` still works. License notices for the bundled libraries are in `THIRD_PARTY_LICENSES`.
- Files to send are hashed in 1 MiB chunks, so hashing a large file no longer loads it into memory.

## 0.1.2

- `search_messages`, `read_chat` and `message_status` now include messages in Messages' Recently Deleted (`chat_recoverable_message_join`), flagged `recentlyDeleted: true` on each message. With Clean Up Automatically on, macOS deletes a verification-code text seconds after its code is AutoFilled, so a search for the code used to come back empty. Fixes #1.
- Works unchanged on a `chat.db` without that table (older macOS).

## 0.1.1

- `typescript` moved from `peerDependencies` to `devDependencies`, so installing the package no longer pulls a TypeScript compiler.
- The server reports its version from `package.json`, so `serverInfo.version` cannot drift from the published version.

## 0.1.0

Initial release.

- Stdio MCP server for macOS Messages, run with Bun, exposing 8 tools: `resolve_contact`, `list_chats`, `read_chat`, `search_messages`, `message_status`, `prepare_send_text`, `prepare_send_file`, `send_prepared`.
- Two-step sends: `prepare_send_*` returns a `previewId` bound to the resolved target and the exact text or file sha256; `send_prepared` requires `confirm: true`, works once per preview and expires after 10 minutes.
- Snapshot reads: `chat.db` and the AddressBook stores are copied (with `-wal` and `-shm`) into a private temp dir and opened read-only; the live databases are never opened. Falls back to a one-shot `launchctl submit` copy job when the host lacks Full Disk Access.
- Decoding of the `attributedBody` typedstream so search and read cover messages whose `text` column is empty.
- Contacts lookup from the AddressBook stores, one card per match with labeled handles; `"me"` reads your own card.
- Routing to an existing `any;-;<handle>` chat when one exists, so RCS/SMS contacts keep their service.
- File sends copy the file under `~/Library/Messages/Attachments/agent-send/` and verify its sha256 before and after the copy.
- Delivery status (`delivered`, `sent`, `pending`, `failed`) from `message_status`, by `previewId`, message guid, or chat and time.
- Environment controls: `IMESSAGE_MCP_DRY_RUN`, `IMESSAGE_MCP_NO_SEND`, `IMESSAGE_MCP_ALLOWED_RECIPIENTS`, `IMESSAGE_MCP_FORCE_LAUNCHD`, `IMESSAGE_MCP_QUIET`, `IMESSAGE_DB`, `IMESSAGE_ADDRESSBOOK_DIR`.
