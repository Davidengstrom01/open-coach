/** Minimal iCalendar (RFC 5545) writer for all-day items. */

export interface IcsItem {
  uid: string;
  date: string; // YYYY-MM-DD, all day
  endDate?: string; // inclusive last day, for multi-day items
  summary: string;
  description?: string | null;
  location?: string | null;
  cancelled?: boolean;
  updatedAt: Date;
}

export function escapeText(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Fold lines longer than 75 octets, never splitting a UTF-8 character. */
export function fold(line: string) {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    const limit = out.length ? 74 : 75; // continuation lines start with a space
    if (bytes + n > limit) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const ymd = (d: string) => d.replaceAll("-", "");
const nextDay = (d: string) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
};
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export function buildIcs(opts: { name: string; tz: string; items: IcsItem[] }) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//open-coach//training calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(opts.name)}`,
    `X-WR-TIMEZONE:${opts.tz}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];
  for (const it of opts.items) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${it.uid}`,
      `DTSTAMP:${stamp(it.updatedAt)}`,
      `LAST-MODIFIED:${stamp(it.updatedAt)}`,
      `DTSTART;VALUE=DATE:${ymd(it.date)}`,
      `DTEND;VALUE=DATE:${ymd(nextDay(it.endDate ?? it.date))}`,
      `SUMMARY:${escapeText(it.summary)}`,
      "TRANSP:TRANSPARENT",
    );
    if (it.description) lines.push(`DESCRIPTION:${escapeText(it.description)}`);
    if (it.location) lines.push(`LOCATION:${escapeText(it.location)}`);
    if (it.cancelled) lines.push("STATUS:CANCELLED");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
