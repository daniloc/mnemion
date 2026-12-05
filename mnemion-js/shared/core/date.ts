// SQLite timestamp parser — pure leaf shared by prime/reports and publications.

/** Parse a SQLite UTC timestamp ("YYYY-MM-DD HH:MM:SS" or ISO 8601) to epoch ms. */
export function parseDbDate(s: string | undefined): number | null {
  if (!s) return null;
  const iso = s.includes("T") ? s : s.replace(" ", "T") + "Z";
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}
