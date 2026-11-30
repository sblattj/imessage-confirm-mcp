// Contacts lookup from the AddressBook SQLite stores (one per Sources/<uuid>/ plus the root one).
// Each card is kept separate with labeled handles, so two people matching one query never get
// flattened into one phone list.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SnapshotSource } from "./snapshot.ts";

export interface ContactHandle {
  kind: "phone" | "email";
  label: string | null;
  value: string;
  /** +E164 for phones (best effort), lowercased address for email. */
  handle: string;
}
export interface ContactCard {
  name: string;
  organization: string | null;
  handles: ContactHandle[];
}

export function addressBookSources(root = join(homedir(), "Library/Application Support/AddressBook")): SnapshotSource[] {
  const out: SnapshotSource[] = [];
  const top = join(root, "AddressBook-v22.abcddb");
  if (existsSync(top)) out.push({ src: top, name: "ab-root.abcddb" });
  const sources = join(root, "Sources");
  if (existsSync(sources)) {
    for (const uuid of readdirSync(sources)) {
      const p = join(sources, uuid, "AddressBook-v22.abcddb");
      if (existsSync(p)) out.push({ src: p, name: `ab-${uuid}.abcddb` });
    }
  }
  return out;
}

export function cleanLabel(l: string | null): string | null {
  if (!l) return null;
  const m = /^_\$!<(.+)>!\$_$/.exec(l);
  return (m ? m[1] : l)!.toLowerCase();
}

/** Best-effort +E164. US default for 10-digit numbers. Returns null when it is not a phone number. */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim();
  const plus = s.startsWith("+");
  const digits = s.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  if (plus) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return `+${digits}`;
}

export function isEmail(s: string): boolean {
  return /^[^\s@;]+@[^\s@;]+\.[^\s@;]+$/.test(s.trim());
}

/** Key used to match a chat.db handle against contacts: last 10 phone digits, or lowercased email. */
export function handleKey(h: string): string {
  if (isEmail(h)) return h.trim().toLowerCase();
  const d = h.replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : d;
}

export function loadCards(dbs: Iterable<Database>): ContactCard[] {
  const cards: ContactCard[] = [];
  for (const db of dbs) {
    const people = db
      .query(`SELECT Z_PK pk, ZFIRSTNAME first, ZMIDDLENAME middle, ZLASTNAME last, ZNICKNAME nick, ZORGANIZATION org FROM ZABCDRECORD`)
      .all() as { pk: number; first: string | null; middle: string | null; last: string | null; nick: string | null; org: string | null }[];
    const phones = db.query(`SELECT ZOWNER owner, ZFULLNUMBER v, ZLABEL label FROM ZABCDPHONENUMBER ORDER BY ZORDERINGINDEX`).all() as { owner: number; v: string | null; label: string | null }[];
    const emails = db.query(`SELECT ZOWNER owner, ZADDRESS v, ZLABEL label FROM ZABCDEMAILADDRESS ORDER BY ZORDERINGINDEX`).all() as { owner: number; v: string | null; label: string | null }[];
    const byOwner = new Map<number, ContactHandle[]>();
    for (const p of phones) {
      if (!p.v) continue;
      const handle = normalizePhone(p.v);
      if (!handle) continue;
      (byOwner.get(p.owner) ?? byOwner.set(p.owner, []).get(p.owner)!).push({ kind: "phone", label: cleanLabel(p.label), value: p.v, handle });
    }
    for (const e of emails) {
      if (!e.v) continue;
      (byOwner.get(e.owner) ?? byOwner.set(e.owner, []).get(e.owner)!).push({ kind: "email", label: cleanLabel(e.label), value: e.v, handle: e.v.trim().toLowerCase() });
    }
    for (const p of people) {
      const name = [p.first, p.middle, p.last].filter(Boolean).join(" ") || p.nick || p.org || "";
      const handles = byOwner.get(p.pk) ?? [];
      if (!name || handles.length === 0) continue;
      cards.push({ name: p.nick && name !== p.nick ? `${name} (${p.nick})` : name, organization: p.org, handles });
    }
  }
  // Dedupe identical cards that appear in more than one source.
  const seen = new Set<string>();
  return cards.filter((c) => {
    const k = `${c.name}|${c.handles.map((h) => h.handle).sort().join(",")}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Every query token must appear in the card's name, nickname or organization (case-insensitive). */
export function searchCards(cards: ContactCard[], query: string, limit = 10): ContactCard[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  return cards
    .filter((c) => {
      const hay = `${c.name} ${c.organization ?? ""}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    })
    .slice(0, limit);
}

export function nameIndex(cards: ContactCard[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of cards) for (const h of c.handles) {
    const k = handleKey(h.handle);
    if (k && !m.has(k)) m.set(k, c.name);
  }
  return m;
}
