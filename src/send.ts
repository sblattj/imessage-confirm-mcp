// Two-step, outward-facing send. prepare_* resolves the exact target and returns a preview id bound to
// (target, kind, exact text or file sha256). send_prepared(previewId, confirm:true) sends exactly that,
// once. Nothing here logs message text, handles or numbers.
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { findChats, participantsOf, type NameOf } from "./messages.ts";
import { isEmail, normalizePhone } from "./contacts.ts";
import { log } from "./log.ts";

export type Runner = (script: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const SCRIPTS = {
  text: resolve(import.meta.dir, "../scripts/send-text.applescript"),
  file: resolve(import.meta.dir, "../scripts/send-file.applescript"),
};

export const osascriptRunner: Runner = async (script, args) => {
  const p = Bun.spawn(["osascript", script, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), 30_000);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
};

export interface Target {
  /** What the AppleScript receives: a chat id ("any;..."), or a +E164 / email handle. */
  value: string;
  isGroup: boolean;
  displayName: string | null;
  participants: { handle: string; name: string | null }[];
  /** Existing chat(s) this target maps to, with service, or "new iMessage chat". */
  route: string;
}

export interface Preview {
  previewId: string;
  kind: "text" | "file";
  target: Target;
  text?: string;
  file?: { source: string; name: string; bytes: number; sha256: string };
  digest: string;
  createdAt: string;
  expiresAt: string;
  warnings: string[];
}

interface Stored extends Preview {
  used: boolean;
}

export interface SendResult {
  status: "accepted_by_messages" | "dry_run";
  previewId: string;
  target: string;
  sentAt?: string;
  scriptOutput?: string;
  wouldRun?: string[];
  note: string;
}

export interface SendDeps {
  db: () => Promise<Database>;
  nameOf: () => Promise<NameOf>;
  runner?: Runner;
  dryRun?: boolean;
  allowlist?: string[];
  ttlMs?: number;
  attachmentsDir?: string;
  now?: () => Date;
}

const MAX_TEXT = 20_000;
const MAX_FILE = 100 * 1024 * 1024;

export const HASH_CHUNK = 1024 * 1024;

/** SHA-256 of a file, read through one fixed buffer so memory does not grow with the file. */
export function sha256File(path: string): string {
  const h = createHash("sha256");
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  const fd = openSync(path, "r");
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

export function stripTrailingNewlines(s: string): string {
  return s.replace(/[\r\n]+$/, "");
}

export class Sender {
  private previews = new Map<string, Stored>();
  readonly sends = new Map<string, { target: string; sentAt: Date }>();
  constructor(private deps: SendDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  private allowed(t: Target): boolean {
    const list = this.deps.allowlist;
    if (!list || list.length === 0) return true;
    const keys = new Set([t.value, ...t.participants.map((p) => p.handle)].map((x) => x.toLowerCase()));
    if (t.isGroup) return list.some((a) => a.toLowerCase() === t.value.toLowerCase());
    return list.some((a) => keys.has(a.toLowerCase()) || keys.has((normalizePhone(a) ?? "").toLowerCase()));
  }

  async resolveTarget(to: string): Promise<Target> {
    const raw = to.trim();
    const db = await this.deps.db();
    const nameOf = await this.deps.nameOf();
    if (raw.includes(";")) {
      const chat = findChats(db, raw).find((c) => c.guid === raw);
      if (!chat) throw new Error(`no chat with id ${raw}: use list_chats to get a chat id`);
      return {
        value: chat.guid,
        isGroup: chat.style === 43,
        displayName: chat.display_name || null,
        participants: participantsOf(db, chat.rowid, nameOf),
        route: `existing chat ${chat.guid} (${chat.service_name ?? "unknown service"})`,
      };
    }
    let handle: string | null = null;
    if (isEmail(raw)) handle = raw.toLowerCase();
    else if (/^[+\d][\d\s().-]{6,}$/.test(raw)) handle = normalizePhone(raw);
    if (!handle) throw new Error(`"to" must be a +E164 phone, an email handle, or a chat id. For a name, call resolve_contact first.`);
    const chats = findChats(db, handle).filter((c) => c.style !== 43);
    const anyChat = chats.find((c) => c.guid === `any;-;${handle}`);
    return {
      value: handle,
      isGroup: false,
      displayName: nameOf(handle),
      participants: [{ handle, name: nameOf(handle) }],
      route: anyChat ? `existing chat ${anyChat.guid} (${anyChat.service_name ?? "unknown service"})` : "new iMessage chat (no existing chat with this handle)",
    };
  }

  private store(p: Omit<Preview, "previewId" | "createdAt" | "expiresAt" | "digest">): Preview {
    const now = this.now();
    const previewId = randomUUID();
    const digest = createHash("sha256")
      .update(JSON.stringify([p.kind, p.target.value, p.text ?? null, p.file?.sha256 ?? null]))
      .digest("hex")
      .slice(0, 16);
    const full: Stored = {
      ...p,
      previewId,
      digest,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + (this.deps.ttlMs ?? 10 * 60_000)).toISOString(),
      used: false,
    };
    this.previews.set(previewId, full);
    const { used: _u, ...pub } = full;
    log(`prepared ${p.kind} preview ${previewId.slice(0, 8)}`);
    return pub;
  }

  async prepareText(to: string, text: string): Promise<Preview> {
    const body = stripTrailingNewlines(text);
    if (!body.trim()) throw new Error("text is empty");
    if (body.length > MAX_TEXT) throw new Error(`text is longer than ${MAX_TEXT} characters`);
    const target = await this.resolveTarget(to);
    if (!this.allowed(target)) throw new Error("recipient is not in IMESSAGE_MCP_ALLOWED_RECIPIENTS");
    const warnings: string[] = [];
    if (body.includes("\u2014")) warnings.push("text contains an em dash");
    if (target.route.startsWith("new iMessage")) warnings.push("no existing chat: Messages will try iMessage; an Android (RCS/SMS) contact can fail with error 22");
    return this.store({ kind: "text", target, text: body, warnings });
  }

  async prepareFile(to: string, filePath: string): Promise<Preview> {
    const source = resolve(filePath.replace(/^~(?=\/)/, homedir()));
    const st = statSync(source, { throwIfNoEntry: false });
    if (!st || !st.isFile()) throw new Error("file not found or not a regular file");
    if (st.size === 0) throw new Error("file is empty");
    if (st.size > MAX_FILE) throw new Error("file is larger than 100 MB");
    const target = await this.resolveTarget(to);
    if (!this.allowed(target)) throw new Error("recipient is not in IMESSAGE_MCP_ALLOWED_RECIPIENTS");
    const warnings: string[] = [];
    if (!/\.(jpe?g|png|gif|heic|mov|mp4|m4a|pdf)$/i.test(source)) warnings.push("non-media file: an RCS/SMS contact may not receive it (SMS fallback error 4); send a PNG instead");
    return this.store({ kind: "file", target, file: { source, name: basename(source), bytes: st.size, sha256: sha256File(source) }, warnings });
  }

  async send(previewId: string, confirm: boolean, opts: { dryRun?: boolean } = {}): Promise<SendResult> {
    if (confirm !== true) throw new Error("refused: confirm must be true");
    const p = this.previews.get(previewId);
    if (!p) throw new Error("unknown previewId: call prepare_send_text or prepare_send_file first");
    if (p.used) throw new Error("previewId was already used; prepare again to send again");
    if (this.now().getTime() > Date.parse(p.expiresAt)) throw new Error("previewId expired; prepare again");
    if (!this.allowed(p.target)) throw new Error("recipient is not in IMESSAGE_MCP_ALLOWED_RECIPIENTS");
    if (p.kind === "file" && sha256File(p.file!.source) !== p.file!.sha256) throw new Error("file changed since prepare; prepare again");
    const dry = opts.dryRun || this.deps.dryRun;
    const script = p.kind === "text" ? SCRIPTS.text : SCRIPTS.file;
    if (dry) {
      return {
        status: "dry_run",
        previewId,
        target: p.target.value,
        wouldRun: ["osascript", script, p.kind === "text" ? "<private temp file holding the previewed text>" : "<copy of the file under ~/Library/Messages/Attachments/agent-send/>", p.target.value],
        note: "dry run: nothing was sent; the preview is still usable",
      };
    }
    const runner = this.deps.runner ?? osascriptRunner;
    p.used = true; // single use even if the script fails: never risk a double send
    const sentAt = this.now();
    let tmpDir: string | null = null;
    let arg: string;
    if (p.kind === "text") {
      tmpDir = mkdtempSync(join(tmpdir(), "imsg-mcp-send-"));
      chmodSync(tmpDir, 0o700);
      arg = join(tmpDir, "msg.txt");
      writeFileSync(arg, p.text!, { mode: 0o600 });
    } else {
      const dir = this.deps.attachmentsDir ?? join(homedir(), "Library/Messages/Attachments/agent-send");
      mkdirSync(dir, { recursive: true });
      arg = join(dir, `${sentAt.getTime()}-${p.file!.name}`);
      copyFileSync(p.file!.source, arg);
      // Hash the COPY: the bytes Messages sends must be the bytes that were previewed.
      if (sha256File(arg) !== p.file!.sha256) {
        rmSync(arg, { force: true });
        throw new Error("file changed while copying; prepare again");
      }
    }
    try {
      const r = await runner(script, [arg, p.target.value]);
      if (r.code !== 0) throw new Error(`osascript failed (exit ${r.code}): ${r.stderr.slice(0, 300)}`);
      this.sends.set(previewId, { target: p.target.value, sentAt });
      log(`send ${previewId.slice(0, 8)} accepted by Messages`);
      return {
        status: "accepted_by_messages",
        previewId,
        target: p.target.value,
        sentAt: sentAt.toISOString(),
        scriptOutput: r.stdout,
        note: "Messages accepted it; that is NOT proof of delivery. Call message_status with this previewId (wait ~5 s; a text to yourself stores two rows).",
      };
    } finally {
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
