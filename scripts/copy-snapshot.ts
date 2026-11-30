// launchd helper: copy SQLite stores (db + -wal + -shm) into a private dir, then write copy.done.
// Usage (exec'd by launchd with bun as ProgramArguments[0], never via a shell wrapper):
//   bun copy-snapshot.ts <dstDir> <src1> <name1> [<src2> <name2> ...]
// It only copies. It never opens the databases and never prints their contents.
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dst, ...pairs] = process.argv.slice(2);
if (!dst || pairs.length === 0 || pairs.length % 2) {
  console.error("usage: copy-snapshot.ts <dstDir> <src> <name> ...");
  process.exit(2);
}
try {
  for (let i = 0; i < pairs.length; i += 2) {
    const src = pairs[i]!, name = pairs[i + 1]!;
    for (const suffix of ["", "-wal", "-shm"]) {
      if (suffix === "" || existsSync(src + suffix)) copyFileSync(src + suffix, join(dst, name + suffix));
    }
  }
  writeFileSync(join(dst, "copy.done"), "ok");
} catch (e) {
  writeFileSync(join(dst, "copy.done"), `error: ${(e as { code?: string }).code ?? ""} ${String(e).slice(0, 200)}`);
}
