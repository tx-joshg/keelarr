/**
 * The email as HTML and as plain text.
 *
 * Written for mail clients, not browsers: tables for layout, every style
 * inline, no web fonts, no CSS the Outlook renderer ignores. Artwork comes
 * from public CDNs; anything that depends on an image loading (a poster, a
 * backdrop) has a coloured block and a title behind it, and progress bars and
 * the weekly chart are table cells rather than pictures, so the email reads
 * properly with images blocked.
 */

const INK = "#f2f2f2";
const MUTED = "#a8a8a8";
const GROUND = "#141414";
const PANEL = "#1f1f1f";
const FONT = "Helvetica, Arial, sans-serif";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(value) {
  return /^https?:\/\//.test(String(value || "")) ? escapeHtml(value) : null;
}

function button(label, href, { accent, primary = true }) {
  const url = safeUrl(href);

  if (!url) {
    return "";
  }

  const style = primary
    ? `background:${accent};color:#ffffff;`
    : "background:#3a3a3a;color:#ffffff;";

  return `<a href="${url}" style="${style}display:inline-block;font-family:${FONT};font-size:15px;font-weight:bold;line-height:1;padding:11px 20px;border-radius:4px;text-decoration:none;">${escapeHtml(label)}</a>`;
}

function sectionTitle(title, sub) {
  return `<tr><td style="padding:22px 24px 10px;font-family:${FONT};">
    <div style="font-size:19px;font-weight:bold;color:${INK};">${escapeHtml(title)}</div>
    ${sub ? `<div style="font-size:13px;color:${MUTED};padding-top:4px;">${escapeHtml(sub)}</div>` : ""}
  </td></tr>`;
}

function poster(item, accent) {
  const image = safeUrl(item.image);
  const badge = item.badge
    ? `<div style="font-family:${FONT};font-size:11px;font-weight:bold;color:#ffffff;background:${accent};display:inline-block;padding:2px 6px;border-radius:3px;margin-bottom:4px;">${escapeHtml(item.badge)}</div><br>`
    : "";
  const art = image
    ? `<img src="${image}" width="128" alt="${escapeHtml(item.title)}" style="display:block;width:100%;max-width:128px;height:auto;border-radius:4px;border:0;background:#2a2a2a;">`
    : `<div style="width:100%;height:150px;border-radius:4px;background:#2a2a2a;font-family:${FONT};font-size:14px;font-weight:bold;color:${INK};padding:10px;box-sizing:border-box;">${escapeHtml(item.title)}</div>`;
  const linked = safeUrl(item.url) ? `<a href="${safeUrl(item.url)}" style="text-decoration:none;">${art}</a>` : art;

  return `${badge}${linked}
    <div style="font-family:${FONT};font-size:13px;font-weight:bold;color:${INK};padding-top:6px;">${escapeHtml(item.title)}</div>
    <div style="font-family:${FONT};font-size:12px;color:${MUTED};padding-top:2px;">${escapeHtml(item.caption)}</div>`;
}

function grid(items, columns, cell) {
  const rows = [];

  for (let index = 0; index < items.length; index += columns) {
    const slice = items.slice(index, index + columns);
    const cells = slice.map((item) => `<td width="${Math.floor(100 / columns)}%" valign="top" style="padding:0 5px 16px;">${cell(item)}</td>`);

    while (cells.length < columns) {
      cells.push(`<td width="${Math.floor(100 / columns)}%" style="padding:0 5px;"></td>`);
    }

    rows.push(`<tr>${cells.join("")}</tr>`);
  }

  return `<tr><td style="padding:0 19px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join("")}</table></td></tr>`;
}

function moreLine(count, noun, href) {
  if (!count) {
    return "";
  }

  const text = `And ${count} more ${noun}${count === 1 ? "" : "s"}`;
  const url = safeUrl(href);

  return `<tr><td style="padding:0 24px 8px;font-family:${FONT};font-size:13px;color:${MUTED};">${url ? `<a href="${url}" style="color:${MUTED};">${escapeHtml(text)}</a>` : escapeHtml(text)}</td></tr>`;
}

function renderHero(hero, accent) {
  const image = safeUrl(hero.image);
  const art = image
    ? `<img src="${image}" width="552" alt="" style="display:block;width:100%;height:auto;border:0;border-radius:6px 6px 0 0;">`
    : "";

  return `<tr><td style="padding:18px 24px 6px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PANEL};border-radius:6px;">
      ${art ? `<tr><td>${art}</td></tr>` : ""}
      <tr><td style="padding:18px 20px 22px;font-family:${FONT};">
        <div style="font-size:12px;font-weight:bold;color:#ffffff;background:${accent};display:inline-block;padding:3px 8px;border-radius:3px;text-transform:uppercase;letter-spacing:.04em;">${escapeHtml(hero.tag)}</div>
        <div style="font-size:30px;line-height:1.1;font-weight:bold;color:${INK};padding-top:10px;">${escapeHtml(hero.title)}</div>
        ${hero.detail ? `<div style="font-size:13px;color:${MUTED};padding-top:6px;">${escapeHtml(hero.detail)}</div>` : ""}
        ${hero.blurb ? `<div style="font-size:14px;line-height:1.5;color:#d6d6d6;padding-top:10px;">${escapeHtml(hero.blurb)}</div>` : ""}
        ${hero.url ? `<div style="padding-top:16px;">${button("▶  Play", hero.url, { accent })}</div>` : ""}
      </td></tr>
    </table>
  </td></tr>`;
}

function renderContinue(item, accent) {
  const image = safeUrl(item.image);
  const art = image
    ? `<img src="${image}" width="170" alt="" style="display:block;width:100%;height:auto;border:0;border-radius:4px 4px 0 0;">`
    : `<div style="height:80px;background:#2a2a2a;border-radius:4px 4px 0 0;"></div>`;
  const progress = Math.max(0, Math.min(100, Number(item.progress) || 0));
  const bar = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${progress > 0 ? `<td width="${progress}%" height="4" style="background:${accent};font-size:0;line-height:0;">&nbsp;</td>` : ""}
    ${progress < 100 ? `<td height="4" style="background:#4a4a4a;font-size:0;line-height:0;">&nbsp;</td>` : ""}
  </tr></table>`;
  const linked = safeUrl(item.url) ? `<a href="${safeUrl(item.url)}" style="text-decoration:none;">${art}</a>` : art;

  return `${linked}${bar}
    <div style="font-family:${FONT};font-size:14px;font-weight:bold;color:${INK};padding-top:8px;">${escapeHtml(item.title)}</div>
    <div style="font-family:${FONT};font-size:12px;color:${MUTED};padding-top:2px;">${escapeHtml(item.caption)}</div>`;
}

function renderStats(stats, accent) {
  const max = Math.max(...stats.weeks, 0.1);
  const bars = stats.weeks
    .map((value) => {
      const height = Math.max(2, Math.round((value / max) * 52));
      return `<td valign="bottom" style="padding:0 1px;"><div style="height:${height}px;background:${value > 0 ? accent : "#4a4a4a"};border-radius:2px 2px 0 0;font-size:0;line-height:0;">&nbsp;</div></td>`;
    })
    .join("");
  const change = stats.last90.changePct === null
    ? ""
    : ` · ${stats.last90.changePct >= 0 ? "up" : "down"} ${Math.abs(stats.last90.changePct)}% on the 90 days before`;
  const card = (label, big, line, extra = "") => `<td width="50%" valign="top" style="padding:0 5px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PANEL};border-radius:6px;"><tr><td style="padding:14px;font-family:${FONT};">
      <div style="font-size:12px;font-weight:bold;color:${MUTED};">${escapeHtml(label)}</div>
      <div style="font-size:34px;font-weight:bold;color:${INK};padding-top:6px;line-height:1;">${escapeHtml(big)} <span style="font-size:15px;color:#b3b3b3;">hours</span></div>
      <div style="font-size:13px;color:#b3b3b3;padding-top:6px;">${escapeHtml(line)}</div>
      ${extra}
    </td></tr></table>
  </td>`;
  const chart = `<table role="presentation" width="100%" height="56" cellpadding="0" cellspacing="0" border="0" style="margin-top:10px;"><tr>${bars}</tr></table>`;
  const facts = stats.facts.length
    ? `<tr><td style="padding:10px 19px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${stats.facts
        .map((fact) => `<td width="${Math.floor(100 / stats.facts.length)}%" valign="top" style="padding:0 5px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PANEL};border-radius:6px;"><tr><td style="padding:10px 12px;font-family:${FONT};">
          <div style="font-size:14px;font-weight:bold;color:${INK};">${escapeHtml(fact.value)}</div>
          <div style="font-size:12px;color:${MUTED};padding-top:2px;">${escapeHtml(fact.label)}</div>
        </td></tr></table></td>`)
        .join("")}</tr></table></td></tr>`
    : "";

  return `${sectionTitle("Your watching", "Just you. Nobody else sees these numbers.")}
    <tr><td style="padding:0 19px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      ${card("Last 90 days", stats.last90.hours, `${stats.last90.plays} plays${change}`, chart)}
      ${card("All time", stats.allTime.hours, `${stats.allTime.plays.toLocaleString("en-US")} plays, about ${stats.allTime.days} days of watching`)}
    </tr></table></td></tr>
    ${facts}`;
}

function formatDay(iso) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function renderNewsletterHtml(model, { unsubscribeUrl = null, preferencesUrl = null, replyToStop = false } = {}) {
  const accent = /^#[0-9a-f]{6}$/i.test(model.accent) ? model.accent : "#e3263b";
  const rows = [];

  rows.push(`<tr><td style="padding:18px 24px;border-bottom:1px solid #2a2a2a;font-family:${FONT};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="font-size:16px;font-weight:bold;color:${INK};text-transform:uppercase;letter-spacing:.02em;">${escapeHtml(model.server)}</td>
      <td align="right" style="font-size:13px;color:${MUTED};">${escapeHtml(`${formatDay(model.period.from)} to ${formatDay(model.period.to)}`)}</td>
    </tr></table>
  </td></tr>`);

  rows.push(`<tr><td style="padding:26px 24px 4px;font-family:${FONT};">
    <div style="font-size:27px;line-height:1.15;font-weight:bold;color:${INK};">${escapeHtml(model.greeting.title)}</div>
    <div style="font-size:15px;color:#b3b3b3;padding-top:6px;">${escapeHtml(model.greeting.line)}</div>
  </td></tr>`);

  if (model.note) {
    rows.push(`<tr><td style="padding:14px 24px 0;"><div style="border-left:3px solid ${accent};padding:4px 0 4px 12px;font-family:${FONT};font-size:14px;color:#d0d0d0;">${escapeHtml(model.note)}</div></td></tr>`);
  }

  if (model.hero) {
    rows.push(renderHero(model.hero, accent));
  }

  if (model.newMovies) {
    rows.push(sectionTitle("New movies"));
    rows.push(grid(model.newMovies.items, 4, (item) => poster(item, accent)));
    rows.push(moreLine(model.newMovies.more, "movie", model.requestUrl));
  }

  if (model.newTv) {
    rows.push(sectionTitle("New on TV", "Shows you watch come first"));
    rows.push(grid(model.newTv.items, 4, (item) => poster(item, accent)));
    rows.push(moreLine(model.newTv.more, "show", model.requestUrl));
  }

  if (model.continueWatching) {
    rows.push(sectionTitle("Continue watching", "Pick up where you left off"));
    rows.push(grid(model.continueWatching.items, 3, (item) => renderContinue(item, accent)));
  }

  if (model.comingUp) {
    rows.push(sectionTitle("Coming up this week", "New episodes of what you watch, and what you asked for"));
    rows.push(grid(model.comingUp.items, 4, (item) => poster(item, accent)));
    rows.push(moreLine(model.comingUp.more, "title", null));
  }

  if (model.leavingSoon) {
    rows.push(sectionTitle("Leaving soon", "Watch these before they're removed from the server"));
    rows.push(grid(model.leavingSoon.items, 4, (item) => poster(item, accent)));
    rows.push(moreLine(model.leavingSoon.more, "title", null));
  }

  if (model.stats) {
    rows.push(renderStats(model.stats, accent));
  }

  if (model.requestUrl) {
    rows.push(`<tr><td style="padding:26px 24px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PANEL};border-radius:6px;"><tr>
      <td style="padding:14px 16px;font-family:${FONT};font-size:14px;color:${INK};">Want something that isn't here?</td>
      <td align="right" style="padding:10px 16px;">${button("Request it", model.requestUrl, { accent })}</td>
    </tr></table></td></tr>`);
  }

  const links = [
    safeUrl(preferencesUrl) && `<a href="${safeUrl(preferencesUrl)}" style="color:#c8c8c8;">Choose what you get</a>`,
    safeUrl(unsubscribeUrl) && `<a href="${safeUrl(unsubscribeUrl)}" style="color:#c8c8c8;">Unsubscribe</a>`
  ].filter(Boolean);
  const stop = links.length
    ? links.join(" &nbsp;·&nbsp; ")
    : replyToStop
      ? "Reply to this email if you'd rather not get it."
      : "";

  rows.push(`<tr><td style="padding:24px 24px 28px;font-family:${FONT};font-size:12px;line-height:1.6;color:#8c8c8c;">
    You're getting this because you watch on ${escapeHtml(model.server)}.<br>
    ${stop}${stop ? "<br>" : ""}Sent by Keelarr.
  </td></tr>`);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"><title>${escapeHtml(model.subject)}</title></head>
<body style="margin:0;padding:0;background:#0b0b0b;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(model.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b0b0b" style="background:#0b0b0b;"><tr><td align="center" style="padding:20px 8px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="${GROUND}" style="width:100%;max-width:600px;background:${GROUND};border-radius:8px;">
${rows.join("\n")}
</table>
</td></tr></table>
</body></html>`;
}

export function renderNewsletterText(model, { unsubscribeUrl = null, preferencesUrl = null, replyToStop = false } = {}) {
  const lines = [model.greeting.title, model.greeting.line, ""];

  if (model.note) {
    lines.push(model.note, "");
  }

  if (model.hero) {
    lines.push(`${model.hero.tag.toUpperCase()}: ${model.hero.title}${model.hero.detail ? ` (${model.hero.detail})` : ""}`);
    if (model.hero.url) lines.push(model.hero.url);
    lines.push("");
  }

  const list = (title, section) => {
    if (!section) return;
    lines.push(title);
    for (const item of section.items) {
      lines.push(`- ${item.title}${item.caption ? `, ${item.caption}` : ""}${item.badge ? ` [${item.badge}]` : ""}`);
    }
    if (section.more) lines.push(`- and ${section.more} more`);
    lines.push("");
  };

  list("New movies", model.newMovies);
  list("New on TV", model.newTv);
  list("Continue watching", model.continueWatching);
  list("Coming up this week", model.comingUp);
  list("Leaving soon", model.leavingSoon);

  if (model.stats) {
    lines.push("Your watching");
    lines.push(`- Last 90 days: ${model.stats.last90.hours} hours, ${model.stats.last90.plays} plays`);
    lines.push(`- All time: ${model.stats.allTime.hours} hours, ${model.stats.allTime.plays} plays`);
    for (const fact of model.stats.facts) lines.push(`- ${fact.label}: ${fact.value}`);
    lines.push("");
  }

  if (model.requestUrl) {
    lines.push(`Request something: ${model.requestUrl}`, "");
  }

  lines.push(`You're getting this because you watch on ${model.server}.`);
  if (preferencesUrl) lines.push(`Choose what you get: ${preferencesUrl}`);
  if (unsubscribeUrl) lines.push(`Unsubscribe: ${unsubscribeUrl}`);
  else if (replyToStop) lines.push("Reply to this email if you'd rather not get it.");

  return lines.join("\n");
}
