import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bodyOf, decodeAttributedBody, encodeAttributedBodyForTests } from "../src/decode.ts";
import { appleToIso, dateToAppleNs, parseSince } from "../src/dates.ts";
import { addressBookSources, cleanLabel, handleKey, loadCards, nameIndex, normalizePhone, searchCards } from "../src/contacts.ts";
import { listChats, outgoingStatus, readChat, searchMessages, counts } from "../src/messages.ts";
import { HASH_CHUNK, Sender, sha256File, type Runner } from "../src/send.ts";
import { Snapshot } from "../src/snapshot.ts";
import { ALICE, BASE, BOB, CAROL_EMAIL, GROUP, SHORTCODE, buildChatDb, buildFixtures } from "./fixture.ts";

let fx: ReturnType<typeof buildFixtures>;
let db: Database;
beforeAll(() => {
  fx = buildFixtures();
  db = new Database(fx.chatDb, { readonly: true });
});
afterAll(() => {
  db.close();
  rmSync(fx.dir, { recursive: true, force: true });
});

describe("decodeAttributedBody", () => {
  test("short body round-trips", () => expect(decodeAttributedBody(encodeAttributedBodyForTests("hi there"))).toBe("hi there"));
  test("0x81 uint16 length + non-ASCII", () => {
    const s = "\u2014 curly “q” " + "y".repeat(400);
    expect(decodeAttributedBody(encodeAttributedBodyForTests(s))).toBe(s);
  });
  test("null / garbage", () => {
    expect(decodeAttributedBody(null)).toBeNull();
    expect(decodeAttributedBody(new Uint8Array([1, 2, 3]))).toBeNull();
  });
  test("bodyOf prefers text", () => expect(bodyOf("a", encodeAttributedBodyForTests("b"))).toBe("a"));
});

describe("dates", () => {
  test("apple ns round trip", () => expect(appleToIso(dateToAppleNs(BASE))).toBe(BASE.toISOString()));
  test("relative since", () => expect(parseSince("2h", BASE)!.toISOString()).toBe("2026-11-01T10:00:00.000Z"));
  test("bad since throws", () => expect(() => parseSince("yesterday-ish")).toThrow());
});

describe("contacts", () => {
  test("normalizePhone", () => {
    expect(normalizePhone("(555) 010-0001")).toBe("+15550100001");
    expect(normalizePhone("+44 20 7946 0000")).toBe("+442079460000");
    expect(normalizePhone("12")).toBeNull();
  });
  test("labels and keys", () => {
    expect(cleanLabel("_$!<Mobile>!$_")).toBe("mobile");
    expect(handleKey("+1 (555) 010-0001")).toBe("5550100001");
    expect(handleKey("Carol@Example.com")).toBe("carol@example.com");
  });
  test("two people named Bob stay separate cards", () => {
    const srcs = addressBookSources(fx.ab);
    const cards = loadCards(srcs.map((s) => new Database(s.src, { readonly: true })));
    const bobs = searchCards(cards, "bob sample");
    expect(bobs.map((c) => c.name).sort()).toEqual(["Bob Sample", "Bob Sample Jr"]);
    expect(bobs.every((c) => c.handles.length === 1)).toBe(true);
    expect(nameIndex(cards).get(handleKey(ALICE))).toBe("Alice Example");
    expect(nameIndex(cards).get(CAROL_EMAIL)).toBe("Carol Fixture");
  });
});

describe("reads", () => {
  test("list_chats newest first, decoded preview, group participants", () => {
    const chats = listChats(db, { limit: 10 });
    expect(chats[0]!.chatId).toBe(GROUP);
    expect(chats[0]!.isGroup).toBe(true);
    expect(chats[0]!.participants.length).toBe(3);
    const alice = chats.find((c) => c.chatId === `any;-;${ALICE}`)!;
    expect(alice.lastMessagePreview).toContain("Loved");
    expect(listChats(db, { limit: 2 }).length).toBe(2);
    expect(listChats(db, { since: new Date(BASE.getTime() + 15 * 60_000) }).map((c) => c.chatId)).toEqual([GROUP]);
  });
  test("read_chat by handle merges iMessage + SMS chats, excludes reactions, decodes", () => {
    const r = readChat(db, "(555) 010-0001", { limit: 10 });
    expect(r.chats.length).toBe(2);
    expect(r.messages.map((m) => m.text)).toEqual(["fixture reply with an em dash \u2014 here", "fixture hello from alice", "fixture old sms from alice"]);
    expect(r.messages[0]!.fromMe).toBe(true);
    expect(readChat(db, ALICE, { includeReactions: true }).messages[0]!.kind).toBe("reaction");
  });
  test("read_chat limit/since/before bounds", () => {
    expect(readChat(db, ALICE, { limit: 1 }).messages.length).toBe(1);
    expect(readChat(db, ALICE, { since: BASE }).messages.length).toBe(2);
    expect(readChat(db, ALICE, { before: BASE }).messages.map((m) => m.text)).toEqual(["fixture old sms from alice"]);
  });
  test("attachments are metadata only", () => {
    const m = readChat(db, BOB).messages.find((x) => x.attachments.length && x.attachments[0]!.transferState === 5)!;
    expect(m.attachments[0]).toEqual({ name: "pic.jpg", mimeType: "image/jpeg", uti: "public.jpeg", bytes: 2048, transferState: 5, path: "~/Library/Messages/Attachments/aa/pic.jpg" });
  });
  test("maxChars truncates", () => {
    const m = readChat(db, GROUP, { maxChars: 10 }).messages.find((x) => x.kind === "message")!;
    expect(m.text!.length).toBe(10);
    expect(m.truncated).toBe(true);
  });
  test("unknown chat returns empty", () => expect(readChat(db, "+15550109999").chats).toEqual([]));
  test("search finds attributedBody-only text, case-insensitive, newest first", () => {
    const r = searchMessages(db, "PANCAKE");
    expect(r.hits.map((h) => h.chatId)).toEqual([GROUP, `any;-;${BOB}`]);
    expect(r.windowFullySearched).toBe(true);
  });
  test("search scan cap reports a partial window", () => {
    const r = searchMessages(db, "fixture old sms", { scanLimit: 2 });
    expect(r.hits.length).toBe(0);
    expect(r.scanned).toBe(2);
    expect(r.windowFullySearched).toBe(false);
  });
  test("search chat filter and fromMe", () => {
    expect(searchMessages(db, "fixture", { chat: ALICE, fromMe: true }).hits.length).toBe(1);
  });
  test("outgoing status verdicts", () => {
    const s = outgoingStatus(db, BOB, BASE);
    expect(s.messages.map((m) => m.verdict)).toEqual(["failed", "delivered"]);
    expect(s.messages[0]!.attachments[0]!.transferState).toBe(6);
  });
  test("search includes Recently Deleted rows, flagged (issue #1)", () => {
    const r = searchMessages(db, "fixture passcode");
    expect(r.hits.length).toBe(1);
    expect(r.hits[0]!.chatId).toBe(`SMS;-;${SHORTCODE}`);
    expect(r.hits[0]!.sender).toBe(SHORTCODE);
    expect(r.hits[0]!.recentlyDeleted).toBe(true);
    expect(searchMessages(db, "fixture hello").hits[0]!.recentlyDeleted).toBe(false);
    expect(searchMessages(db, "fixture passcode", { chat: SHORTCODE }).hits.length).toBe(1);
    expect(searchMessages(db, "fixture passcode", { chat: ALICE }).hits.length).toBe(0);
  });
  test("read_chat includes Recently Deleted rows, flagged (issue #1)", () => {
    const r = readChat(db, SHORTCODE);
    expect(r.chats.length).toBe(1);
    expect(r.messages.length).toBe(1);
    expect(r.messages[0]!.recentlyDeleted).toBe(true);
    expect(readChat(db, ALICE).messages.every((m) => !m.recentlyDeleted)).toBe(true);
  });
  test("a chat.db without chat_recoverable_message_join (older macOS) still searches", () => {
    const path = join(fx.dir, "chat-no-recoverable.db");
    buildChatDb(path, { recoverable: false });
    const old = new Database(path, { readonly: true });
    try {
      expect(searchMessages(old, "fixture passcode").hits.length).toBe(0);
      expect(searchMessages(old, "fixture hello").hits[0]!.recentlyDeleted).toBe(false);
      expect(readChat(old, ALICE).messages.length).toBe(3);
      expect(readChat(old, SHORTCODE).messages.length).toBe(0);
    } finally {
      old.close();
    }
  });
  test("counts", () => expect(counts(db).messages).toBe(11));
});

describe("snapshot", () => {
  test("copies, opens read-only, re-copies only on change, cleans up", async () => {
    const snap = new Snapshot([{ src: fx.chatDb, name: "chat.db" }]);
    const a = (await snap.open()).get("chat.db")!;
    expect(snap.route).toBe("direct");
    const g = snap.generation;
    await snap.open();
    expect(snap.generation).toBe(g);
    expect(() => a.run("DELETE FROM message")).toThrow();
    const live = new Database(fx.chatDb);
    expect((live.query("select count(*) n from message").get() as any).n).toBe(11);
    live.close();
    snap.close();
  });
});

describe("snapshot when TCC denies the host", () => {
  test("EACCES on the live path -> fallback copier, TTL refresh, parallel opens share one copy", async () => {
    const { mkdirSync, copyFileSync, chmodSync } = await import("node:fs");
    const locked = join(fx.dir, "locked");
    mkdirSync(locked);
    copyFileSync(fx.chatDb, join(locked, "chat.db"));
    chmodSync(locked, 0o000); // stat and copy both fail with EACCES, like a TCC denial
    const mirror = join(fx.dir, "mirror.db"); // what the privileged helper can read
    copyFileSync(fx.chatDb, mirror);
    let fallbackCalls = 0;
    const snap = new Snapshot([{ src: join(locked, "chat.db"), name: "chat.db" }], {
      blindTtlMs: 100,
      fallbackCopy: async (_s, dir) => {
        fallbackCalls++;
        await Bun.sleep(20);
        copyFileSync(mirror, join(dir, "chat.db"));
      },
    });
    try {
      const [a, b] = await Promise.all([snap.open(), snap.open()]);
      expect(a).toBe(b);
      expect(fallbackCalls).toBe(1);
      expect(snap.route).toBe("launchd");
      expect(counts(a.get("chat.db")!).messages).toBe(11);
      const w = new Database(mirror);
      w.run("INSERT INTO message (ROWID, guid, date) VALUES (99, 'MSG-NEW', 1)");
      w.close();
      await Bun.sleep(250);
      const c = await snap.open();
      expect(fallbackCalls).toBe(2);
      expect(counts(c.get("chat.db")!).messages).toBe(12);
    } finally {
      snap.close();
      chmodSync(locked, 0o700);
    }
  });
});

describe("send gate", () => {
  const calls: string[][] = [];
  const fake: Runner = async (script, args) => {
    calls.push([script, ...args]);
    return { code: 0, stdout: "accepted chat x", stderr: "" };
  };
  const mk = (extra: Partial<ConstructorParameters<typeof Sender>[0]> = {}) =>
    new Sender({ db: async () => db, nameOf: async () => (h) => (h === ALICE ? "Alice Example" : null), runner: fake, attachmentsDir: join(fx.dir, "att"), ...extra });

  test("rejects names; asks for resolve_contact", async () => {
    await expect(mk().prepareText("Alice", "hi")).rejects.toThrow(/resolve_contact/);
  });
  test("unknown chat id refused", async () => {
    await expect(mk().prepareText("any;+;chat0", "hi")).rejects.toThrow(/no chat/);
  });
  test("preview echoes exact recipient, route and text; send needs confirm; single use", async () => {
    const s = mk();
    const p = await s.prepareText("555-010-0001", "hello\n\n");
    expect(p.target.value).toBe(ALICE);
    expect(p.target.displayName).toBe("Alice Example");
    expect(p.target.route).toContain(`any;-;${ALICE}`);
    expect(p.text).toBe("hello");
    await expect(s.send(p.previewId, false)).rejects.toThrow(/confirm/);
    expect(calls.length).toBe(0);
    const r = await s.send(p.previewId, true);
    expect(r.status).toBe("accepted_by_messages");
    expect(r.note).toMatch(/NOT proof of delivery/);
    expect(calls.length).toBe(1);
    expect(calls[0]![2]).toBe(ALICE);
    await expect(s.send(p.previewId, true)).rejects.toThrow(/already used/);
    expect(calls.length).toBe(1);
  });
  test("group preview lists participants and display name", async () => {
    const p = await mk().prepareText(GROUP, "hi all");
    expect(p.target.isGroup).toBe(true);
    expect(p.target.displayName).toBe("Test Group");
    expect(p.target.participants.length).toBe(3);
  });
  test("new chat warns", async () => {
    const p = await mk().prepareText("+15550109999", "hi");
    expect(p.warnings.join(" ")).toMatch(/new|no existing chat/);
  });
  test("dry run never calls the runner and keeps the preview usable", async () => {
    const before = calls.length;
    const s = mk({ dryRun: true });
    const p = await s.prepareText(ALICE, "hi");
    const r = await s.send(p.previewId, true);
    expect(r.status).toBe("dry_run");
    expect(calls.length).toBe(before);
    const r2 = await s.send(p.previewId, true);
    expect(r2.status).toBe("dry_run");
  });
  test("expired preview refused", async () => {
    let now = new Date();
    const s = mk({ now: () => now, ttlMs: 1000 });
    const p = await s.prepareText(ALICE, "hi");
    now = new Date(now.getTime() + 5000);
    await expect(s.send(p.previewId, true)).rejects.toThrow(/expired/);
  });
  test("allowlist", async () => {
    const s = mk({ allowlist: [ALICE] });
    await expect(s.prepareText(BOB, "hi")).rejects.toThrow(/ALLOWED/);
    expect((await s.prepareText(ALICE, "hi")).target.value).toBe(ALICE);
  });
  test("file: hash bound, changed file refused, copy under attachments dir", async () => {
    const f = join(fx.dir, "pic.png");
    writeFileSync(f, "fake-png-1");
    const s = mk();
    const p = await s.prepareFile(BOB, f);
    expect(p.file!.sha256).toHaveLength(64);
    writeFileSync(f, "fake-png-2");
    await expect(s.send(p.previewId, true)).rejects.toThrow(/changed/);
    const p2 = await s.prepareFile(BOB, f);
    const n = calls.length;
    await s.send(p2.previewId, true);
    expect(calls[n]![1]!.startsWith(join(fx.dir, "att"))).toBe(true);
    expect(calls[n]![2]).toBe(BOB);
  });
});

describe("file hashing", () => {
  // Counts bytes per hash step, so loading the whole file again would fail here without timing anything.
  test("feeds the hash from one buffer of at most HASH_CHUNK", () => {
    const file = join(fx.dir, "large.bin");
    const data = Buffer.alloc(HASH_CHUNK * 3 + 123, 7);
    writeFileSync(file, data);
    const want = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const steps = spyOn(Object.getPrototypeOf(createHash("sha256")), "update");
    try {
      expect(sha256File(file)).toBe(want);
      const chunks = steps.mock.calls.map((c: any[]) => c[0] as Uint8Array);
      expect(chunks.map((c) => c.length)).toEqual([HASH_CHUNK, HASH_CHUNK, HASH_CHUNK, 123]);
      expect(new Set(chunks.map((c) => c.buffer)).size).toBe(1);
      expect(chunks[0]!.buffer.byteLength).toBe(HASH_CHUNK); // the buffer is not the whole file
    } finally {
      steps.mockRestore();
    }
  });
});
