// End-to-end through the shipped entry point: pack the package as it ships, unpack it into a
// directory with no node_modules, spawn it over stdio against the fixture DBs, list tools, call them.
// A fake `osascript` first on PATH records any call to a marker file, and the test asserts it was never
// reached by a send (sends run in dry-run mode only).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ALICE, GROUP, buildFixtures } from "./fixture.ts";

let fx: ReturnType<typeof buildFixtures>;
let client: Client;
let marker: string;
let entry: string;
let packed: string;
let env: Record<string, string>;
const repo = resolve(import.meta.dir, "..");

const connect = async (extra: Record<string, string> = {}) => {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["--no-install", entry], env: { ...env, ...extra }, stderr: "ignore" }));
  return c;
};

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  return { isError: !!r.isError, text, json: r.isError ? null : JSON.parse(text) };
};

beforeAll(async () => {
  fx = buildFixtures();
  const bin = join(fx.dir, "bin");
  mkdirSync(bin);
  marker = join(fx.dir, "osascript-called");
  writeFileSync(join(bin, "osascript"), `#!/bin/sh\necho "$@" >> "${marker}"\nexit 99\n`);
  chmodSync(join(bin, "osascript"), 0o755);
  // Fake launchctl: runs a submitted job's program right here, so no launchd job is ever created.
  writeFileSync(join(bin, "launchctl"), `#!/bin/sh\n[ "$1" = submit ] || exit 0\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(join(bin, "launchctl"), 0o755);

  rmSync(join(repo, "dist"), { recursive: true, force: true });
  const run = (cmd: string[], cwd: string) => {
    const r = Bun.spawnSync(cmd, { cwd });
    if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr}`);
  };
  const tgz = join(fx.dir, "pkg.tgz");
  run([process.execPath, "pm", "pack", "--filename", tgz], repo); // prepack builds the bundle
  run(["/usr/bin/tar", "-xzf", tgz, "-C", fx.dir], fx.dir);
  packed = join(fx.dir, "package");
  entry = join(packed, "dist/index.js");
  env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: fx.dir,
    TMPDIR: fx.dir,
    IMESSAGE_DB: fx.chatDb,
    IMESSAGE_ADDRESSBOOK_DIR: fx.ab,
    IMESSAGE_MCP_DRY_RUN: "1",
    IMESSAGE_MCP_QUIET: "1",
  };
  client = await connect();
}, 60_000);
afterAll(async () => {
  await client?.close();
  rmSync(fx.dir, { recursive: true, force: true });
});

test("the package is one bundled file with nothing to install", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  expect(pkg.dependencies ?? {}).toEqual({});
  expect(pkg.bin["imessage-confirm-mcp"]).toBe("dist/index.js");
  expect(readdirSync(join(packed, "dist"))).toEqual(["index.js"]);
  expect(readFileSync(entry, "utf8").startsWith("#!/usr/bin/env bun")).toBe(true);
});

test("every bundled library has its license notice in the package", () => {
  const out = join(fx.dir, "meta");
  const r = Bun.spawnSync([process.execPath, "build", "src/index.ts", "--target=bun", `--outdir=${out}`, `--metafile=${join(out, "meta.json")}`], { cwd: repo });
  expect(r.exitCode).toBe(0);
  const inputs = Object.keys(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).inputs);
  const names = new Set(inputs.flatMap((i) => i.split("node_modules/").length > 1 ? [i.split("node_modules/").pop()!.match(/^(@[^/]+\/)?[^/]+/)![0]] : []));
  expect(names.size).toBeGreaterThan(0);
  const notices = readFileSync(join(packed, "THIRD_PARTY_LICENSES"), "utf8");
  for (const n of names) expect(notices).toContain(`\n${n} (`);
});

test("lists the expected tools", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(["list_chats", "message_status", "prepare_send_file", "prepare_send_text", "read_chat", "resolve_contact", "search_messages", "send_prepared"]);
});

test("resolve_contact returns separate cards with chat ids", async () => {
  const r = await call("resolve_contact", { query: "alice" });
  expect(r.json.matches.length).toBe(1);
  expect(r.json.matches[0].handles[0].handle).toBe(ALICE);
  expect(r.json.matches[0].handles[0].chatIds.sort()).toEqual([`SMS;-;${ALICE}`, `any;-;${ALICE}`].sort());
  const bobs = await call("resolve_contact", { query: "bob" });
  expect(bobs.json.matches.length).toBe(2);
  expect(bobs.json.note).toMatch(/several/);
});

test("list_chats / read_chat / search_messages with contact names", async () => {
  const chats = (await call("list_chats", { limit: 3 })).json.chats;
  expect(chats[0].chatId).toBe(GROUP);
  expect(chats[0].participants.map((p: any) => p.name)).toContain("Alice Example");
  const rc = (await call("read_chat", { chat: ALICE, limit: 5 })).json;
  expect(rc.messages[1].senderName).toBe("Alice Example");
  const s = (await call("search_messages", { query: "pancake", since: "3650d" })).json;
  expect(s.hits.length).toBe(2);
  expect((await call("read_chat", { chat: "+15550109999" })).isError).toBe(true);
});

test("send flow: prepare -> confirm required -> dry run; osascript never reached", async () => {
  const p = (await call("prepare_send_text", { to: ALICE, text: "fixture test text" })).json;
  expect(p.target.value).toBe(ALICE);
  expect(p.text).toBe("fixture test text");
  const noConfirm = await call("send_prepared", { previewId: p.previewId });
  expect(noConfirm.isError).toBe(true);
  const falseConfirm = await call("send_prepared", { previewId: p.previewId, confirm: false });
  expect(falseConfirm.isError).toBe(true);
  const r = await call("send_prepared", { previewId: p.previewId, confirm: true });
  expect(r.json.status).toBe("dry_run");
  expect((await call("prepare_send_text", { to: "Alice Example", text: "x" })).isError).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

test("prepare_send_file: preview, then dry run names a script that exists beside the bundle", async () => {
  const file = join(fx.dir, "pic.png");
  writeFileSync(file, "fake-png");
  const p = (await call("prepare_send_file", { to: ALICE, path: file })).json;
  expect(p.file.sha256).toBe(new Bun.CryptoHasher("sha256").update("fake-png").digest("hex"));
  const r = (await call("send_prepared", { previewId: p.previewId, confirm: true })).json;
  expect(r.status).toBe("dry_run");
  expect(r.wouldRun[1]).toEndWith("package/scripts/send-file.applescript");
  expect(existsSync(r.wouldRun[1])).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

test("launchd copy route finds the copy helper beside the bundle", async () => {
  const c = await connect({ IMESSAGE_MCP_FORCE_LAUNCHD: "1" });
  try {
    const r: any = await c.callTool({ name: "list_chats", arguments: { limit: 1 } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text).chats[0].chatId).toBe(GROUP);
  } finally {
    await c.close();
  }
});

test("message_status by chat", async () => {
  const r = (await call("message_status", { chat: "+15550100002", since: "3650d" })).json;
  expect(r.messages.map((m: any) => m.verdict)).toEqual(["failed", "delivered"]);
});

test("control: the fake osascript trap does record a call (resolve_contact me runs it)", async () => {
  expect(existsSync(marker)).toBe(false);
  const r = await call("resolve_contact", { query: "me" });
  expect(r.json.matches).toEqual([]); // fake osascript exits 99 -> no card
  const script = readFileSync(marker, "utf8").trim();
  expect(script).toEndWith("package/scripts/my-card.applescript");
  expect(existsSync(script)).toBe(true);
});
