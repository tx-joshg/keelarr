/**
 * The calendar as an iCalendar feed (RFC 5545), for a phone or Google
 * Calendar to subscribe to. Titles and dates only: no keys, no addresses.
 */

function escapeText(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

/** Lines are folded at 75 octets, continuation lines start with a space. */
function fold(line) {
  const bytes = Buffer.from(line, "utf8");

  if (bytes.length <= 75) return line;

  const parts = [];
  let current = "";

  for (const char of line) {
    if (Buffer.byteLength(current + char, "utf8") > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = char;
    } else {
      current += char;
    }
  }

  parts.push(current);
  return parts.join("\r\n ");
}

function utcStamp(epochMs) {
  return new Date(epochMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function dateValue(day) {
  return day.replace(/-/g, "");
}

function nextDay(day) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

const STATUS_WORDS = {
  downloaded: "Downloaded",
  airing: "Airing now",
  aired: "Aired, importing",
  missing: "Missing",
  upcoming: "Upcoming",
  leaving: "Leaving",
  scheduled: "Scheduled"
};

export function renderIcs(events, { tz = "UTC", name = "Keelarr", now = Date.now(), host = "keelarr" } = {}) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Keelarr//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(name)}`,
    `X-WR-TIMEZONE:${escapeText(tz)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H"
  ];

  for (const event of events) {
    const summary = event.kind === "episode"
      ? `${event.title} ${event.subtitle.split(" · ")[0]}`
      : event.kind === "movie"
        ? `${event.title} (${event.subtitle.split(" · ")[0].toLowerCase()})`
        : event.kind === "album"
          ? `${event.title}: ${event.subtitle}`
          : event.kind === "leaving"
            ? event.items ? `${event.title}: ${event.subtitle}` : `${event.title} leaves`
            : event.title;
    const description = [
      event.subtitle,
      event.note,
      `Status: ${STATUS_WORDS[event.status] || event.status}`,
      event.requestedBy?.length ? `Requested by ${event.requestedBy.join(", ")}` : null,
      event.items?.length ? `${event.items.slice(0, 40).map((item) => item.title).join(", ")}${event.items.length > 40 ? `, and ${event.items.length - 40} more` : ""}` : null
    ].filter(Boolean).join("\n");

    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${escapeText(event.id)}@${escapeText(host)}`);
    lines.push(`DTSTAMP:${utcStamp(now)}`);

    if (event.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dateValue(event.day)}`);
      lines.push(`DTEND;VALUE=DATE:${dateValue(nextDay(event.day))}`);
    } else if (event.wallClock) {
      const local = event.start.replace(/[-:]/g, "").slice(0, 15);
      lines.push(`DTSTART;TZID=${tz}:${local}`);
      lines.push("DURATION:PT15M");
    } else {
      const start = Date.parse(event.start);
      const minutes = Math.max(5, Number(event.runtime) || 30) * Math.max(1, event.folded || 1);
      lines.push(`DTSTART:${utcStamp(start)}`);
      lines.push(`DTEND:${utcStamp(start + minutes * 60_000)}`);
    }

    lines.push(`SUMMARY:${escapeText(summary)}`);
    lines.push(`DESCRIPTION:${escapeText(description)}`);
    lines.push(`CATEGORIES:${escapeText(event.source)}`);
    lines.push("TRANSP:TRANSPARENT");
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
