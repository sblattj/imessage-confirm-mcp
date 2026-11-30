// Read-only access to TCC-protected SQLite stores (chat.db, AddressBook) WITHOUT touching them.
//
// We never open the live database. We copy db + -wal + -shm into a private 0700 temp dir and open
// the COPY read-only. `immutable=1` on the live file is NOT used: it skips
// the WAL, so the newest rows (and the delivery status of a just-sent message) would vanish.
//
// TCC: a direct copy works when the host's responsible process (the terminal) has Full Disk Access.
// When it does not (EPERM/EACCES), we fall back to a one-shot launchd job that execs bun DIRECTLY
// (no shell wrapper, so the job's program is bun itself and Full Disk Access is granted to a single
// known executable) to copy into our private dir.
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { log } from "./log.ts";

const PREFIX = "imsg-mcp-";
const live = new Set<string>();

export type CopyRoute = "direct" | "launchd";

export interface SnapshotSource {
  /** Absolute path of the live SQLite file. */
  src: string;
  /** File name inside the snapshot dir (the -wal/-shm siblings follow it). */
  name: string;
}

export interface SnapshotOptions {
  forceLaunchd?: boolean;
  bunPath?: string;
  /** How long to wait for the launchd copy job (ms). */
  launchdTimeoutMs?: number;
  /** Cache TTL used when the live file cannot be stat'ed or copied directly (TCC). */
  blindTtlMs?: number;
  /** Replaces the launchd copier (tests inject a fake). */
  fallbackCopy?: (sources: SnapshotSource[], dir: string) => Promise<void>;
}

function isPermissionError(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === "EPERM" || code === "EACCES";
}

function makePrivateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), `${PREFIX}${process.pid}-`));
  chmodSync(dir, 0o700);
  live.add(dir);
  return dir;
}

export function removeDir(dir: string) {
  live.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Remove snapshot dirs left by dead server processes (they hold full message copies). */
export function sweepStaleSnapshots() {
  let removed = 0;
  const base = tmpdir();
  for (const ent of readdirSync(base)) {
    const m = new RegExp(`^${PREFIX}(\\d+)-`).exec(ent);
    if (!m) continue;
    const pid = Number(m[1]);
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = (e as { code?: string }).code === "EPERM";
    }
    if (!alive || pid === process.pid && !live.has(join(base, ent))) {
      rmSync(join(base, ent), { recursive: true, force: true });
      removed++;
    }
  }
  if (removed) log(`swept ${removed} stale snapshot dir(s)`);
}

let cleanupInstalled = false;
export function installCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  const clean = () => {
    for (const d of [...live]) removeDir(d);
  };
  process.on("exit", clean);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      clean();
      process.exit(0);
    });
  }
}

function copyDirect(sources: SnapshotSource[], dir: string) {
  for (const s of sources) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = s.src + suffix;
      if (suffix === "" || existsSync(from)) copyFileSync(from, join(dir, s.name + suffix));
    }
  }
}

const HELPER = resolve(import.meta.dir, "../scripts/copy-snapshot.ts");
let jobSeq = 0;

async function copyViaLaunchd(sources: SnapshotSource[], dir: string, opts: SnapshotOptions) {
  const bun = opts.bunPath ?? process.execPath;
  const label = `local.imessage-mcp.copy.${process.pid}.${Date.now()}.${jobSeq++}`;
  const logFile = join(dir, "copy.log");
  const args = [bun, HELPER, dir, ...sources.flatMap((s) => [s.src, s.name])];
  const submit = Bun.spawnSync(["launchctl", "submit", "-l", label, "-o", logFile, "-e", logFile, "--", ...args]);
  if (submit.exitCode !== 0) throw new Error(`launchctl submit failed (exit ${submit.exitCode})`);
  const deadline = Date.now() + (opts.launchdTimeoutMs ?? 30_000);
  const done = join(dir, "copy.done");
  try {
    while (Date.now() < deadline) {
      if (existsSync(done)) break;
      await Bun.sleep(150);
    }
  } finally {
    Bun.spawnSync(["launchctl", "remove", label]);
  }
  if (!existsSync(done)) {
    const tail = existsSync(logFile) ? (await Bun.file(logFile).text()).slice(-300) : "(no log)";
    throw new Error(`launchd copy did not finish: ${tail}`);
  }
  const status = (await Bun.file(done).text()).trim();
  if (status !== "ok") throw new Error(`launchd copy failed: ${status.slice(0, 300)}`);
}

/** A cached, read-only snapshot of one or more SQLite stores. Re-copies when the live files change. */
export class Snapshot {
  private dir: string | null = null;
  private key = "";
  private dbs = new Map<string, Database>();
  route: CopyRoute | null = null;
  /** Bumps every time a fresh copy is taken (callers cache derived data per generation). */
  generation = 0;
  constructor(private sources: SnapshotSource[], private opts: SnapshotOptions = {}) {}

  /** Set once a direct copy was denied: from then on, change detection uses a TTL. */
  private denied = false;
  private inflight: Promise<Map<string, Database>> | null = null;

  /** size+mtime of each db and -wal, or null when it cannot be stat'ed (TCC can block stat too, and
   *  existsSync would silently say "missing", freezing the key and serving a stale copy forever). */
  private liveKey(): string | null {
    if (this.denied) return null;
    const parts: string[] = [];
    for (const s of this.sources) {
      for (const x of ["", "-wal"]) {
        try {
          const st = statSync(s.src + x);
          parts.push(`${st.size}:${st.mtimeMs}`);
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === "ENOENT" && x === "-wal") parts.push("-");
          else return null;
        }
      }
    }
    return parts.join("|");
  }

  private async fallback(dir: string) {
    if (this.opts.fallbackCopy) await this.opts.fallbackCopy(this.sources, dir);
    else await copyViaLaunchd(this.sources, dir, this.opts);
    this.route = "launchd";
  }

  /** Return open read-only handles, keyed by source name. */
  async open(): Promise<Map<string, Database>> {
    // Parallel tool calls share one in-flight copy instead of each taking (and orphaning) one.
    this.inflight ??= this.openInner().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async openInner(): Promise<Map<string, Database>> {
    const k = this.liveKey();
    const key = k ?? `blind:${Math.floor(Date.now() / (this.opts.blindTtlMs ?? 5000))}`;
    if (this.dir && key === this.key) return this.dbs;
    this.close();
    const dir = makePrivateDir();
    try {
      if (this.opts.forceLaunchd || this.denied) {
        await this.fallback(dir);
      } else {
        try {
          copyDirect(this.sources, dir);
          this.route = "direct";
        } catch (e) {
          if (!isPermissionError(e)) throw e;
          log("direct copy denied by TCC, using launchd helper");
          this.denied = true;
          await this.fallback(dir);
        }
      }
      for (const s of this.sources) {
        const db = new Database(join(dir, s.name), { readonly: true });
        db.exec("PRAGMA query_only = ON");
        this.dbs.set(s.name, db);
      }
    } catch (e) {
      removeDir(dir);
      this.dbs.clear();
      throw e;
    }
    this.dir = dir;
    // A denial discovered during this open switches change detection to the TTL key.
    this.key = this.denied && k !== null ? `blind:${Math.floor(Date.now() / (this.opts.blindTtlMs ?? 5000))}` : key;
    this.generation++;
    return this.dbs;
  }

  close() {
    for (const db of this.dbs.values()) db.close();
    this.dbs.clear();
    if (this.dir) removeDir(this.dir);
    this.dir = null;
    this.key = "";
  }
}
