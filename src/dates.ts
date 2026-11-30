// Apple stores message dates as nanoseconds since 2001-01-01 (older rows: seconds).
export const APPLE_EPOCH_UNIX_S = 978_307_200;

export function appleToDate(v: number | bigint | null | undefined): Date | null {
  if (v == null) return null;
  const n = Number(v);
  if (!n) return null;
  const seconds = n > 1e12 ? n / 1e9 : n;
  return new Date((seconds + APPLE_EPOCH_UNIX_S) * 1000);
}

export function appleToIso(v: number | bigint | null | undefined): string | null {
  return appleToDate(v)?.toISOString() ?? null;
}

/** Integer Apple-ns for a JS date. Computed in JS on purpose: SQLite strftime() returns TEXT,
 *  and in SQLite an INTEGER compared with TEXT is never greater, so the filter would match nothing. */
export function dateToAppleNs(d: Date): number {
  return Math.round((d.getTime() / 1000 - APPLE_EPOCH_UNIX_S) * 1e9);
}

/** Parse an ISO timestamp or a relative duration like "90m", "48h", "7d". */
export function parseSince(s: string | undefined, now = new Date()): Date | undefined {
  if (!s) return undefined;
  const rel = /^(\d+)\s*([mhdw])$/i.exec(s.trim());
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const ms = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[unit as "m" | "h" | "d" | "w"];
    return new Date(now.getTime() - n * ms);
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`bad time "${s}": use ISO 8601 or a duration like 48h / 7d`);
  return d;
}
