// Synthetic chat.db + AddressBook stores. Every name, number and message here is INVENTED
// (555-01xx numbers are reserved for fiction; example.com is reserved). No real data.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dateToAppleNs } from "../src/dates.ts";
import { encodeAttributedBodyForTests } from "../src/decode.ts";

export const ALICE = "+15550100001";
export const BOB = "+15550100002";
export const CAROL_EMAIL = "carol@example.com";
export const ME = "+15550100099";
/** A fictional SMS short code that sends verification codes. */
export const SHORTCODE = "55501";
export const GROUP = "any;+;chat900000000000000001";
export const BASE = new Date("2026-11-01T12:00:00Z");
export const at = (minutes: number) => dateToAppleNs(new Date(BASE.getTime() + minutes * 60_000));

export function buildChatDb(path: string, opts: { recoverable?: boolean } = {}) {
  const recoverable = opts.recoverable ?? true;
  const db = new Database(path, { create: true });
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, text TEXT, attributedBody BLOB, handle_id INTEGER, service TEXT,
      error INTEGER DEFAULT 0, date INTEGER, date_read INTEGER DEFAULT 0, date_delivered INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0,
      item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, uti TEXT, mime_type TEXT, transfer_state INTEGER, is_outgoing INTEGER, transfer_name TEXT, total_bytes INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
  `);
  // Recently Deleted (macOS 13+): the message row stays, its chat link moves here.
  if (recoverable) db.exec(`CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER, delete_date INTEGER, ck_sync_state INTEGER DEFAULT 0)`);
  db.run(`INSERT INTO handle VALUES (1, ?, 'iMessage'), (2, ?, 'RCS'), (3, ?, 'iMessage'), (4, ?, 'SMS')`, [ALICE, BOB, CAROL_EMAIL, SHORTCODE]);
  db.run(
    `INSERT INTO chat VALUES (1, ?, 45, ?, 'iMessage', NULL), (2, ?, 45, ?, 'RCS', NULL), (3, ?, 43, 'chat900000000000000001', 'iMessage', 'Test Group'),
     (4, 'SMS;-;${ALICE}', 45, ?, 'SMS', NULL), (5, ?, 45, ?, 'iMessage', NULL),
     (6, 'SMS;-;${SHORTCODE}', 45, ?, 'SMS', NULL)`,
    [`any;-;${ALICE}`, ALICE, `any;-;${BOB}`, BOB, GROUP, ALICE, `any;-;${CAROL_EMAIL}`, CAROL_EMAIL, SHORTCODE],
  );
  db.run(`INSERT INTO chat_handle_join VALUES (1,1),(2,2),(3,1),(3,2),(3,3),(4,1),(5,3),(6,4)`);
  let id = 0;
  const add = (chat: number, o: { text?: string | null; ab?: string; from?: number; me?: boolean; min: number; sent?: number; delivered?: number; error?: number; amt?: number; item?: number; service?: string; deleted?: boolean }) => {
    id++;
    db.run(
      `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, service, error, date, is_from_me, is_sent, is_delivered, associated_message_type, item_type)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, `MSG-${id}`, o.text ?? null, o.ab ? encodeAttributedBodyForTests(o.ab) : null, o.me ? 0 : o.from ?? 0, o.service ?? "iMessage", o.error ?? 0, at(o.min), o.me ? 1 : 0, o.sent ?? (o.me ? 1 : 0), o.delivered ?? 0, o.amt ?? 0, o.item ?? 0],
    );
    if (o.deleted) {
      if (recoverable) db.run(`INSERT INTO chat_recoverable_message_join (chat_id, message_id, delete_date) VALUES (?,?,?)`, [chat, id, at(o.min) + 4e9]);
    } else db.run(`INSERT INTO chat_message_join VALUES (?,?,?)`, [chat, id, at(o.min)]);
    return id;
  };
  add(1, { text: "fixture hello from alice", from: 1, min: 0 });
  add(1, { ab: "fixture reply with an em dash \u2014 here", me: true, min: 1, delivered: 1 });
  add(1, { amt: 2000, text: "Loved “fixture reply”", from: 1, min: 2 });
  add(4, { text: "fixture old sms from alice", from: 1, min: -600, service: "SMS" });
  add(2, { ab: "fixture rcs note about the pancake recipe", from: 2, min: 10, service: "RCS" });
  const pic = add(2, { text: "￼", me: true, min: 11, service: "RCS", sent: 1, delivered: 1 });
  const bad = add(2, { text: "￼", me: true, min: 12, service: "RCS", sent: 0, error: 25 });
  add(3, { ab: "x".repeat(300) + " long group pancake message", from: 3, min: 20 });
  add(3, { item: 1, min: 21, from: 1 });
  add(5, { text: "fixture email-handle chat", from: 3, min: 5 });
  // A verification-code text that Clean Up Automatically moved to Recently Deleted after AutoFill.
  add(6, { text: "Your fixture passcode is 000000. It expires in 10 minutes.", from: 4, min: 30, service: "SMS", deleted: true });
  db.run(`INSERT INTO attachment VALUES (1,'A1','~/Library/Messages/Attachments/aa/pic.jpg','public.jpeg','image/jpeg',5,1,'pic.jpg',2048),
    (2,'A2','~/Library/Messages/Attachments/bb/doc.html','public.html','text/html',6,1,'doc.html',4096)`);
  db.run(`UPDATE message SET cache_has_attachments=1 WHERE ROWID IN (?,?)`, [pic, bad]);
  db.run(`INSERT INTO message_attachment_join VALUES (?,1),(?,2)`, [pic, bad]);
  db.close();
}

export function buildAddressBook(root: string) {
  const dir = join(root, "Sources", "00000000-FIXTURE");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "AddressBook-v22.abcddb"), { create: true });
  db.exec(`
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZMIDDLENAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT);
    CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT, ZLABEL TEXT, ZORDERINGINDEX INTEGER);
    CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT, ZLABEL TEXT, ZORDERINGINDEX INTEGER);
  `);
  db.run(`INSERT INTO ZABCDRECORD VALUES (1,'Alice',NULL,'Example',NULL,NULL),(2,'Bob',NULL,'Sample',NULL,NULL),(3,'Bob',NULL,'Sample Jr',NULL,NULL),(4,'Carol',NULL,'Fixture',NULL,'Example Org')`);
  db.run(`INSERT INTO ZABCDPHONENUMBER VALUES (1,1,'(555) 010-0001','_$!<Mobile>!$_',0),(2,2,'555.010.0002','_$!<Mobile>!$_',0),(3,3,'+1 555 010 0003','_$!<Home>!$_',0)`);
  db.run(`INSERT INTO ZABCDEMAILADDRESS VALUES (1,4,'Carol@Example.com','_$!<Work>!$_',0)`);
  db.close();
}

export function buildFixtures() {
  const dir = mkdtempSync(join(tmpdir(), "imsg-fixture-"));
  const chatDb = join(dir, "chat.db");
  buildChatDb(chatDb);
  const ab = join(dir, "AddressBook");
  buildAddressBook(ab);
  return { dir, chatDb, ab };
}
