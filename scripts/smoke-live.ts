// Live READ-ONLY smoke test against the real chat.db. Prints counts and PASS/FAIL labels only:
// no message text, handles, names or numbers ever reach stdout.
//   bun scripts/smoke-live.ts            # direct-copy route + launchd route + stdio tools
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { homedir, tmpdir } from "node:os";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { counts } from "../src/messages.ts";
import { Snapshot } from "../src/snapshot.ts";

const src = join(homedir(), "Library/Messages/chat.db");
const snapDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("imsg-mcp-")).length;
const verdict = (label: string, ok: boolean, detail = "") => console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
let failed = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  verdict(label, ok, detail);
};

const direct = new Snapshot([{ src, name: "chat.db" }]);
const t0 = Date.now();
const c1 = counts((await direct.open()).get("chat.db")!);
check("direct snapshot opens real chat.db", direct.route === "direct", `route=${direct.route} ${Date.now() - t0}ms messages=${c1.messages} chats=${c1.chats}`);
direct.close();

const viaLaunchd = new Snapshot([{ src, name: "chat.db" }], { forceLaunchd: true });
const t1 = Date.now();
try {
  const c2 = counts((await viaLaunchd.open()).get("chat.db")!);
  check("launchd snapshot opens real chat.db", viaLaunchd.route === "launchd", `${Date.now() - t1}ms messages=${c2.messages}`);
  check("both routes agree on chats/handles", c1.chats === c2.chats && c1.handles === c2.handles, `chats ${c1.chats}/${c2.chats}`);
  check("both routes agree on messages (+/- new arrivals)", Math.abs(c1.messages - c2.messages) <= 5, `${c1.messages}/${c2.messages}`);
} catch (e) {
  check("launchd snapshot opens real chat.db", false, String(e).slice(0, 200));
} finally {
  viaLaunchd.close();
}

const client = new Client({ name: "smoke", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dir, "../src/index.ts")],
    env: { ...(process.env as Record<string, string>), IMESSAGE_MCP_DRY_RUN: "1", IMESSAGE_MCP_QUIET: "1" },
    stderr: "ignore",
  }),
);
const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name} errored`);
  return JSON.parse(r.content[0].text);
};
try {
  const tools = (await client.listTools()).tools.length;
  check("stdio server lists 8 tools", tools === 8, `n=${tools}`);
  const chats = (await call("list_chats", { limit: 5 })).chats;
  check("list_chats returns 5 chats", chats.length === 5, `n=${chats.length}`);
  const named = chats.flatMap((c: any) => c.participants).filter((p: any) => p.name).length;
  check("contact names resolved for some participants", named > 0, `named=${named}`);
  const rc = await call("read_chat", { chat: chats[0].chatId, limit: 10 });
  const withText = rc.messages.filter((m: any) => m.text).length;
  check("read_chat returns bounded messages with decoded text", rc.messages.length > 0 && rc.messages.length <= 10 && withText > 0, `n=${rc.messages.length} withText=${withText}`);
  const s = await call("search_messages", { query: "the", since: "30d", limit: 5, scanLimit: 5000 });
  check("search_messages bounded", s.hits.length <= 5 && s.scanned <= 5000, `hits=${s.hits.length} scanned=${s.scanned} full=${s.windowFullySearched}`);
  const st = await call("message_status", { chat: chats[0].chatId, since: "30d" });
  check("message_status returns verdicts", Array.isArray(st.messages), `n=${st.messages.length}`);
  const rcContacts = await call("resolve_contact", { query: "a", limit: 3 });
  check("resolve_contact returns cards", rcContacts.matches.length > 0, `n=${rcContacts.matches.length}`);
  const me = await call("resolve_contact", { query: "me" });
  check("resolve_contact me returns own card handles", (me.matches[0]?.handles.length ?? 0) > 0, `handles=${me.matches[0]?.handles.length ?? 0}`);
  check("control: snapshot dir exists while server is up", snapDirs() > 0, `dirs=${snapDirs()}`);
} catch (e) {
  check("stdio tool calls", false, String(e).slice(0, 200));
} finally {
  await client.close();
}
await Bun.sleep(500);
check("no snapshot dirs left after server exit", snapDirs() === 0, `dirs=${snapDirs()}`);
console.log(failed ? `SMOKE FAIL (${failed})` : "SMOKE PASS");
process.exit(failed ? 1 : 0);
