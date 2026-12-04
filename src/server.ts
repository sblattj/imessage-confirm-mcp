import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { addressBookSources, handleKey, loadCards, nameIndex, searchCards, normalizePhone, type ContactCard } from "./contacts.ts";
import { parseSince } from "./dates.ts";
import { findChats, listChats, messageByGuid, outgoingStatus, readChat, searchMessages, type NameOf } from "./messages.ts";
import { Sender, type Runner } from "./send.ts";
import { Snapshot, type SnapshotOptions } from "./snapshot.ts";
import { appleToIso } from "./dates.ts";
import pkg from "../package.json" with { type: "json" };

export interface ServerConfig {
  chatDbPath: string;
  addressBookDir: string;
  snapshot: SnapshotOptions;
  dryRun: boolean;
  noSend: boolean;
  allowlist: string[];
  runner?: Runner;
  /** Returns the user's own card (Contacts "my card"). Injected in tests. */
  myCard?: () => Promise<ContactCard | null>;
}

export function configFromEnv(env = process.env): ServerConfig {
  return {
    chatDbPath: env.IMESSAGE_DB || join(homedir(), "Library/Messages/chat.db"),
    addressBookDir: env.IMESSAGE_ADDRESSBOOK_DIR || join(homedir(), "Library/Application Support/AddressBook"),
    snapshot: { forceLaunchd: env.IMESSAGE_MCP_FORCE_LAUNCHD === "1" },
    dryRun: env.IMESSAGE_MCP_DRY_RUN === "1",
    noSend: env.IMESSAGE_MCP_NO_SEND === "1",
    allowlist: (env.IMESSAGE_MCP_ALLOWED_RECIPIENTS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

const MY_CARD_SCRIPT = join(import.meta.dir, "../scripts/my-card.applescript");
async function myCardViaContacts(): Promise<ContactCard | null> {
  const p = Bun.spawn(["osascript", MY_CARD_SCRIPT], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), 20_000);
  const out = await new Response(p.stdout).text();
  clearTimeout(timer);
  if ((await p.exited) !== 0) return null;
  const card: ContactCard = { name: "", organization: null, handles: [] };
  for (const line of out.split(/\r?\n/)) {
    const [k, v] = line.split("\t");
    if (!v) continue;
    if (k === "name") card.name = v;
    if (k === "phone") {
      const h = normalizePhone(v);
      if (h) card.handles.push({ kind: "phone", label: null, value: v, handle: h });
    }
    if (k === "email") card.handles.push({ kind: "email", label: null, value: v, handle: v.toLowerCase() });
  }
  return card;
}

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 1) }] });
function wrap<A>(fn: (a: A) => Promise<unknown> | unknown) {
  return async (a: A) => {
    try {
      return json(await fn(a));
    } catch (e) {
      return { content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
    }
  };
}

const since = z.string().optional().describe('ISO 8601 time or a duration back from now, e.g. "48h", "7d", "2w"');

export function createServer(cfg: ServerConfig) {
  const chatSnap = new Snapshot([{ src: cfg.chatDbPath, name: "chat.db" }], cfg.snapshot);
  let abSnap: Snapshot | null = null;
  let cardsCache: { gen: number; cards: ContactCard[]; index: Map<string, string> } | null = null;

  const chatDb = async (): Promise<Database> => (await chatSnap.open()).get("chat.db")!;
  async function cards() {
    abSnap ??= new Snapshot(addressBookSources(cfg.addressBookDir), cfg.snapshot);
    const dbs = await abSnap.open();
    if (!cardsCache || cardsCache.gen !== abSnap.generation) {
      const cs = loadCards(dbs.values());
      cardsCache = { gen: abSnap.generation, cards: cs, index: nameIndex(cs) };
    }
    return cardsCache;
  }
  const nameOf = async (): Promise<NameOf> => {
    try {
      const { index } = await cards();
      return (h) => (h ? index.get(handleKey(h)) ?? null : null);
    } catch {
      return () => null; // contacts unavailable: reads still work, just without names
    }
  };
  const sender = new Sender({ db: chatDb, nameOf, runner: cfg.runner, dryRun: cfg.dryRun, allowlist: cfg.allowlist });

  const server = new McpServer({ name: "imessage-confirm-mcp", version: pkg.version });

  server.registerTool(
    "resolve_contact",
    {
      description:
        'Look up people in macOS Contacts by name (all words must match) and return each card separately with its labeled phone/email handles, plus any existing Messages chat ids for each handle. Query "me" returns your own card. Use the handle or chatId as the "to" of a send.',
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(25).optional() },
    },
    wrap(async ({ query, limit }) => {
      const db = await chatDb();
      let found: ContactCard[];
      if (query.trim().toLowerCase() === "me") {
        const me = await (cfg.myCard ?? myCardViaContacts)();
        found = me ? [me] : [];
      } else {
        found = searchCards((await cards()).cards, query, limit ?? 10);
      }
      return {
        matches: found.map((c) => ({
          name: c.name,
          organization: c.organization,
          handles: c.handles.map((h) => {
            const chats = findChats(db, h.handle).filter((x) => x.style !== 43);
            const last = chats.length
              ? (db.query(`SELECT max(message_date) d FROM chat_message_join WHERE chat_id IN (${chats.map(() => "?").join(",")})`).get(...chats.map((x) => x.rowid)) as { d: number | null }).d
              : null;
            return { kind: h.kind, label: h.label, handle: h.handle, chatIds: chats.map((x) => x.guid), lastMessageAt: appleToIso(last) };
          }),
        })),
        note: found.length > 1 ? "several cards matched: confirm which person before sending" : undefined,
      };
    }),
  );

  server.registerTool(
    "list_chats",
    {
      description: "List recent Messages chats (1:1 and groups), newest first, with participants, chat id (a send target), and a short preview of the last message.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional().describe("default 20"), since, previewChars: z.number().int().min(1).max(500).optional() },
    },
    wrap(async ({ limit, since: s, previewChars }) => ({ chats: listChats(await chatDb(), { limit, since: parseSince(s), nameOf: await nameOf(), previewChars }) })),
  );

  server.registerTool(
    "read_chat",
    {
      description:
        "Read messages from one chat, newest first. `chat` is a chat id from list_chats, or a person's handle (+E164 phone or email: all their 1:1 chats are merged). Attachments are metadata only (name, type, size, transfer state, path). Includes messages in Recently Deleted, flagged `recentlyDeleted: true`.",
      inputSchema: {
        chat: z.string().min(1),
        limit: z.number().int().min(1).max(200).optional().describe("default 30"),
        since,
        before: z.string().optional().describe("ISO 8601 or duration; only messages older than this"),
        includeReactions: z.boolean().optional(),
        maxChars: z.number().int().min(1).max(20000).optional().describe("per-message text cap, default 2000"),
      },
    },
    wrap(async (a) => {
      const r = readChat(await chatDb(), a.chat, { limit: a.limit, since: parseSince(a.since), before: parseSince(a.before), includeReactions: a.includeReactions, maxChars: a.maxChars, nameOf: await nameOf() });
      if (r.chats.length === 0) throw new Error("no chat matches that id or handle");
      return r;
    }),
  );

  server.registerTool(
    "search_messages",
    {
      description:
        "Case-insensitive text search over message bodies (decodes attributedBody, so recent messages are covered), newest first. Bounded by `since` (default 365d) and `scanLimit` rows; `windowFullySearched:false` means older messages in the window were not searched, so an empty result is not proof of absence. Includes messages in Recently Deleted (for example a verification code that Clean Up Automatically removed after AutoFill), flagged `recentlyDeleted: true`.",
      inputSchema: {
        query: z.string().min(1),
        chat: z.string().optional().describe("restrict to one chat id or handle"),
        since: since.default("365d"),
        limit: z.number().int().min(1).max(100).optional().describe("max hits, default 20"),
        scanLimit: z.number().int().min(1).max(200000).optional().describe("max rows scanned, default 20000"),
        fromMe: z.boolean().optional(),
      },
    },
    wrap(async (a) => searchMessages(await chatDb(), a.query, { chat: a.chat, since: parseSince(a.since), limit: a.limit, scanLimit: a.scanLimit, fromMe: a.fromMe, nameOf: await nameOf() })),
  );

  server.registerTool(
    "message_status",
    {
      description:
        'Delivery status of sent messages: by previewId (from send_prepared), by message guid, or by chat + since. Verdict per row: delivered / sent / pending / failed (error != 0 or attachment transfer_state 6). Good: error 0, is_sent, attachment transfer_state 5.',
      inputSchema: {
        previewId: z.string().optional(),
        messageGuid: z.string().optional(),
        chat: z.string().optional(),
        since: since.describe('with chat: look at your messages since then (default "15m")'),
      },
    },
    wrap(async (a) => {
      const db = await chatDb();
      const names = await nameOf();
      if (a.messageGuid) return { message: messageByGuid(db, a.messageGuid, names) };
      if (a.previewId) {
        const s = sender.sends.get(a.previewId);
        if (!s) throw new Error("no send recorded for that previewId in this server session");
        return { sentAt: s.sentAt.toISOString(), ...outgoingStatus(db, s.target, s.sentAt, { nameOf: names }) };
      }
      if (a.chat) return outgoingStatus(db, a.chat, parseSince(a.since ?? "15m")!, { nameOf: names });
      throw new Error("pass previewId, messageGuid, or chat");
    }),
  );

  if (!cfg.noSend) {
    server.registerTool(
      "prepare_send_text",
      {
        description:
          'Step 1 of 2 to send a text. Resolves the exact recipient and returns a preview (recipient handle, name, route, exact text) with a previewId. NOTHING is sent. Show the preview to the user and get an explicit OK, then call send_prepared. `to` is a +E164 phone, an email handle, or a chat id (groups); never a name (use resolve_contact).',
        inputSchema: { to: z.string().min(1), text: z.string().min(1) },
      },
      wrap(async ({ to, text }) => sender.prepareText(to, text)),
    );
    server.registerTool(
      "prepare_send_file",
      {
        description:
          "Step 1 of 2 to send an image or file. Resolves the recipient and hashes the file; returns a preview with a previewId. NOTHING is sent. Show the preview to the user and get an explicit OK, then call send_prepared.",
        inputSchema: { to: z.string().min(1), path: z.string().min(1).describe("absolute path of the file") },
      },
      wrap(async ({ to, path }) => sender.prepareFile(to, path)),
    );
    server.registerTool(
      "send_prepared",
      {
        description:
          "Step 2 of 2: send exactly what a prepare_send_* preview showed. Requires confirm:true and only works once per previewId (expires after 10 minutes). Only call after the user approved that exact preview. Messages accepting it is not proof of delivery: follow with message_status.",
        inputSchema: { previewId: z.string().min(1), confirm: z.literal(true), dryRun: z.boolean().optional() },
      },
      wrap(async ({ previewId, confirm, dryRun }) => sender.send(previewId, confirm, { dryRun })),
    );
  }

  return { server, sender, close: () => { chatSnap.close(); abSnap?.close(); }, chatSnap };
}
