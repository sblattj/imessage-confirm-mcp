// Read-only queries over a chat.db snapshot. All results are bounded (limit/since/scan caps).
import type { Database } from "bun:sqlite";
import { appleToIso, dateToAppleNs } from "./dates.ts";
import { bodyOf } from "./decode.ts";
import { isEmail, normalizePhone } from "./contacts.ts";

export type NameOf = (handle: string | null | undefined) => string | null;
const noNames: NameOf = () => null;

export interface ChatRow {
  chatId: string; // chat.guid, e.g. "any;-;+15550100001" or "any;+;chat123"; usable as a send target
  isGroup: boolean;
  displayName: string | null;
  identifier: string;
  service: string | null;
  participants: { handle: string; name: string | null }[];
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastFromMe: boolean | null;
}

export interface AttachmentMeta {
  name: string | null;
  mimeType: string | null;
  uti: string | null;
  bytes: number | null;
  transferState: number | null;
  path: string | null;
}

export interface MessageRow {
  id: number;
  guid: string;
  chatId: string;
  at: string | null;
  fromMe: boolean;
  sender: string | null;
  senderName: string | null;
  kind: "message" | "reaction" | "event";
  text: string | null;
  truncated: boolean;
  service: string | null;
  isSent: boolean;
  isDelivered: boolean;
  isRead: boolean;
  error: number;
  deliveredAt: string | null;
  readAt: string | null;
  attachments: AttachmentMeta[];
  /** In Messages' Recently Deleted (linked through `chat_recoverable_message_join`), e.g. a
   *  verification code that Clean Up Automatically removed after AutoFill (issue #1). */
  recentlyDeleted: boolean;
}

const clamp = (n: number | undefined, def: number, max: number) => Math.max(1, Math.min(max, Math.floor(n ?? def)));

function cut(s: string | null, max: number): { text: string | null; truncated: boolean } {
  if (s == null) return { text: null, truncated: false };
  return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
}

export function participantsOf(db: Database, chatRowId: number, nameOf: NameOf) {
  const hs = db
    .query(`SELECT h.id FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id WHERE chj.chat_id = ? ORDER BY h.id`)
    .all(chatRowId) as { id: string }[];
  return hs.map((h) => ({ handle: h.id, name: nameOf(h.id) }));
}

/** Chats matching a chat guid, a chat_identifier, or a person's handle (phone/email). */
export function findChats(db: Database, ref: string): { rowid: number; guid: string; style: number; display_name: string | null; chat_identifier: string; service_name: string | null }[] {
  const r = ref.trim();
  const cands = new Set([r]);
  const phone = !r.includes(";") && !isEmail(r) ? normalizePhone(r) : null;
  if (phone) cands.add(phone);
  if (isEmail(r)) cands.add(r.toLowerCase());
  const list = [...cands];
  const ph = list.map(() => "?").join(",");
  return db
    .query(`SELECT ROWID rowid, guid, style, display_name, chat_identifier, service_name FROM chat WHERE guid IN (${ph}) OR chat_identifier IN (${ph}) ORDER BY ROWID`)
    .all(...list, ...list) as any[];
}

function lastMessage(db: Database, chatRowId: number) {
  return db
    .query(
      `SELECT m.date, m.text, m.attributedBody ab, m.is_from_me me FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id
       WHERE cmj.chat_id = ? ORDER BY cmj.message_date DESC LIMIT 1`,
    )
    .get(chatRowId) as { date: number; text: string | null; ab: Uint8Array | null; me: number } | null;
}

export function listChats(db: Database, opts: { limit?: number; since?: Date; nameOf?: NameOf; previewChars?: number } = {}): ChatRow[] {
  const limit = clamp(opts.limit, 20, 200);
  const nameOf = opts.nameOf ?? noNames;
  const since = opts.since ? dateToAppleNs(opts.since) : 0;
  const rows = db
    .query(
      `SELECT c.ROWID rowid, c.guid, c.style, c.display_name, c.chat_identifier, c.service_name,
              (SELECT max(cmj.message_date) FROM chat_message_join cmj WHERE cmj.chat_id = c.ROWID) last_date
       FROM chat c WHERE last_date IS NOT NULL AND last_date >= ? ORDER BY last_date DESC LIMIT ?`,
    )
    .all(since, limit) as { rowid: number; guid: string; style: number; display_name: string | null; chat_identifier: string; service_name: string | null; last_date: number }[];
  const pc = clamp(opts.previewChars, 80, 500);
  return rows.map((c) => {
    const lm = lastMessage(db, c.rowid);
    const body = lm ? bodyOf(lm.text, lm.ab) : null;
    return {
      chatId: c.guid,
      isGroup: c.style === 43,
      displayName: c.display_name || null,
      identifier: c.chat_identifier,
      service: c.service_name,
      participants: participantsOf(db, c.rowid, nameOf),
      lastMessageAt: appleToIso(c.last_date),
      lastMessagePreview: cut(body, pc).text,
      lastFromMe: lm ? lm.me === 1 : null,
    };
  });
}

const MSG_COLS = `m.ROWID id, m.guid, m.date, m.is_from_me me, m.text, m.attributedBody ab, m.service, m.error, m.is_sent, m.is_delivered,
  m.is_read, m.date_delivered, m.date_read, m.associated_message_type amt, m.item_type, m.cache_has_attachments att, h.id sender, c.guid chat_guid, cmj.deleted`;

const hasRecoverable = new WeakMap<Database, boolean>();
/** The chat <-> message link as a subquery that callers alias `cmj`: live links plus, where the
 *  table exists (macOS 13+), Recently Deleted links, so a deleted-but-recoverable row is still
 *  found. `deleted` is 1 for a Recently Deleted row. */
function chatLink(db: Database): string {
  let has = hasRecoverable.get(db);
  if (has === undefined) {
    has = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_recoverable_message_join'").get();
    hasRecoverable.set(db, has);
  }
  const live = "SELECT chat_id, message_id, 0 AS deleted FROM chat_message_join";
  return has ? `(${live} UNION ALL SELECT chat_id, message_id, 1 AS deleted FROM chat_recoverable_message_join)` : `(${live})`;
}

function kindOf(amt: number | null, itemType: number | null): MessageRow["kind"] {
  if (amt && amt >= 2000) return "reaction";
  if (itemType && itemType !== 0) return "event";
  return "message";
}

function attachmentsFor(db: Database, ids: number[]): Map<number, AttachmentMeta[]> {
  const out = new Map<number, AttachmentMeta[]>();
  if (ids.length === 0) return out;
  const rows = db
    .query(
      `SELECT maj.message_id mid, a.transfer_name name, a.mime_type, a.uti, a.total_bytes, a.transfer_state, a.filename
       FROM message_attachment_join maj JOIN attachment a ON a.ROWID = maj.attachment_id
       WHERE maj.message_id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids) as any[];
  for (const r of rows) {
    const list = out.get(r.mid) ?? [];
    list.push({ name: r.name, mimeType: r.mime_type, uti: r.uti, bytes: r.total_bytes, transferState: r.transfer_state, path: r.filename });
    out.set(r.mid, list);
  }
  return out;
}

function toRow(r: any, atts: Map<number, AttachmentMeta[]>, nameOf: NameOf, maxChars: number): MessageRow {
  const t = cut(bodyOf(r.text, r.ab), maxChars);
  return {
    id: r.id,
    guid: r.guid,
    chatId: r.chat_guid,
    at: appleToIso(r.date),
    fromMe: r.me === 1,
    sender: r.me === 1 ? null : r.sender ?? null,
    senderName: r.me === 1 ? "me" : nameOf(r.sender),
    kind: kindOf(r.amt, r.item_type),
    text: t.text,
    truncated: t.truncated,
    service: r.service,
    isSent: r.is_sent === 1,
    isDelivered: r.is_delivered === 1,
    isRead: r.is_read === 1,
    error: r.error ?? 0,
    deliveredAt: appleToIso(r.date_delivered),
    readAt: appleToIso(r.date_read),
    attachments: atts.get(r.id) ?? [],
    recentlyDeleted: r.deleted === 1,
  };
}

export function readChat(
  db: Database,
  ref: string,
  opts: { limit?: number; since?: Date; before?: Date; nameOf?: NameOf; maxChars?: number; includeReactions?: boolean } = {},
): { chats: { chatId: string; isGroup: boolean; displayName: string | null; participants: { handle: string; name: string | null }[] }[]; messages: MessageRow[] } {
  const nameOf = opts.nameOf ?? noNames;
  const chats = findChats(db, ref);
  if (chats.length === 0) return { chats: [], messages: [] };
  const limit = clamp(opts.limit, 30, 200);
  const since = opts.since ? dateToAppleNs(opts.since) : 0;
  // Apple-ns dates (~8e17) exceed Number.MAX_SAFE_INTEGER, so "no upper bound" must omit the clause.
  const beforeSql = opts.before ? "AND m.date < ?" : "";
  const beforeArg = opts.before ? [dateToAppleNs(opts.before)] : [];
  const ids = chats.map((c) => c.rowid);
  const reactions = opts.includeReactions ? "" : "AND (m.associated_message_type IS NULL OR m.associated_message_type < 2000)";
  const rows = db
    .query(
      `SELECT ${MSG_COLS} FROM ${chatLink(db)} cmj JOIN message m ON m.ROWID = cmj.message_id JOIN chat c ON c.ROWID = cmj.chat_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE cmj.chat_id IN (${ids.map(() => "?").join(",")}) AND m.date >= ? ${beforeSql} ${reactions}
       ORDER BY m.date DESC LIMIT ?`,
    )
    .all(...ids, since, ...beforeArg, limit) as any[];
  const atts = attachmentsFor(db, rows.filter((r) => r.att).map((r) => r.id));
  return {
    chats: chats.map((c) => ({ chatId: c.guid, isGroup: c.style === 43, displayName: c.display_name || null, participants: participantsOf(db, c.rowid, nameOf) })),
    messages: rows.map((r) => toRow(r, atts, nameOf, clamp(opts.maxChars, 2000, 20000))),
  };
}

export interface SearchResult {
  hits: MessageRow[];
  scanned: number;
  /** false when the scan cap stopped the search before the whole `since` window was covered. */
  windowFullySearched: boolean;
  oldestScannedAt: string | null;
}

/** Case-insensitive substring search over decoded bodies (most recent rows have NULL `text`, so
 *  SQL LIKE would miss them). Newest first, bounded. */
export function searchMessages(
  db: Database,
  query: string,
  opts: { limit?: number; since?: Date; chat?: string; scanLimit?: number; fromMe?: boolean; nameOf?: NameOf; maxChars?: number } = {},
): SearchResult {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error("query is empty");
  const nameOf = opts.nameOf ?? noNames;
  const limit = clamp(opts.limit, 20, 100);
  const scanLimit = clamp(opts.scanLimit, 20000, 200000);
  const since = opts.since ? dateToAppleNs(opts.since) : 0;
  const where: string[] = ["m.date >= ?", "(m.associated_message_type IS NULL OR m.associated_message_type < 2000)"];
  const params: (number | string)[] = [since];
  if (opts.chat) {
    const chats = findChats(db, opts.chat);
    if (chats.length === 0) return { hits: [], scanned: 0, windowFullySearched: true, oldestScannedAt: null };
    where.push(`cmj.chat_id IN (${chats.map(() => "?").join(",")})`);
    params.push(...chats.map((c) => c.rowid));
  }
  if (opts.fromMe !== undefined) {
    where.push("m.is_from_me = ?");
    params.push(opts.fromMe ? 1 : 0);
  }
  // prepare(), not query(): query() caches the statement, and breaking out of iterate() below
  // would leave that cached statement mid-step for the next identical search.
  const stmt = db.prepare(
    `SELECT ${MSG_COLS} FROM message m JOIN ${chatLink(db)} cmj ON cmj.message_id = m.ROWID JOIN chat c ON c.ROWID = cmj.chat_id
     LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE ${where.join(" AND ")} ORDER BY m.date DESC LIMIT ?`,
  );
  const hitsRaw: any[] = [];
  let scanned = 0;
  let oldest: number | null = null;
  try {
    for (const r of stmt.iterate(...params, scanLimit + 1) as Iterable<any>) {
      if (scanned === scanLimit) {
        scanned++;
        break;
      }
      scanned++;
      oldest = r.date;
      const body = bodyOf(r.text, r.ab);
      if (body && body.toLowerCase().includes(q)) {
        hitsRaw.push(r);
        if (hitsRaw.length >= limit) break;
      }
    }
  } finally {
    stmt.finalize();
  }
  const capped = scanned > scanLimit;
  const atts = attachmentsFor(db, hitsRaw.filter((r) => r.att).map((r) => r.id));
  return {
    hits: hitsRaw.map((r) => toRow(r, atts, nameOf, clamp(opts.maxChars, 500, 20000))),
    scanned: Math.min(scanned, scanLimit),
    windowFullySearched: !capped && hitsRaw.length < limit,
    oldestScannedAt: appleToIso(oldest),
  };
}

export type Verdict = "delivered" | "sent" | "failed" | "pending";
export function verdictOf(m: MessageRow): Verdict {
  if (m.error !== 0 || m.attachments.some((a) => a.transferState === 6)) return "failed";
  if (m.isDelivered) return "delivered";
  if (m.isSent) return "sent";
  return "pending";
}

/** Outgoing messages in a chat at or after `since`, newest first, with a verdict per row. */
export function outgoingStatus(db: Database, ref: string, since: Date, opts: { limit?: number; nameOf?: NameOf } = {}) {
  const chats = findChats(db, ref);
  if (chats.length === 0) return { chats: [], messages: [] as (MessageRow & { verdict: Verdict })[] };
  const ids = chats.map((c) => c.rowid);
  const rows = db
    .query(
      `SELECT ${MSG_COLS} FROM ${chatLink(db)} cmj JOIN message m ON m.ROWID = cmj.message_id JOIN chat c ON c.ROWID = cmj.chat_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE cmj.chat_id IN (${ids.map(() => "?").join(",")}) AND m.is_from_me = 1 AND m.date >= ? ORDER BY m.date DESC LIMIT ?`,
    )
    .all(...ids, dateToAppleNs(new Date(since.getTime() - 2000)), clamp(opts.limit, 10, 50)) as any[];
  const atts = attachmentsFor(db, rows.filter((r) => r.att).map((r) => r.id));
  return {
    chats: chats.map((c) => c.guid),
    messages: rows.map((r) => {
      const m = toRow(r, atts, opts.nameOf ?? noNames, 200);
      return { ...m, verdict: verdictOf(m) };
    }),
  };
}

export function messageByGuid(db: Database, guid: string, nameOf: NameOf = noNames) {
  const r = db
    .query(
      `SELECT ${MSG_COLS} FROM message m JOIN ${chatLink(db)} cmj ON cmj.message_id = m.ROWID JOIN chat c ON c.ROWID = cmj.chat_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.guid = ? LIMIT 1`,
    )
    .get(guid) as any;
  if (!r) return null;
  const m = toRow(r, attachmentsFor(db, r.att ? [r.id] : []), nameOf, 200);
  return { ...m, verdict: verdictOf(m) };
}

/** Aggregate counts only (used by the live smoke test: no content leaves this function). */
export function counts(db: Database) {
  const one = (sql: string) => (db.query(sql).get() as { n: number }).n;
  return {
    messages: one("SELECT count(*) n FROM message"),
    chats: one("SELECT count(*) n FROM chat"),
    handles: one("SELECT count(*) n FROM handle"),
    attachments: one("SELECT count(*) n FROM attachment"),
    maxMessageRowId: one("SELECT max(ROWID) n FROM message"),
  };
}
