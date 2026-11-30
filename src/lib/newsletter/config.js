import { formatClockTime, parseClockTime } from "../clock.js";

/**
 * The newsletter's settings.
 *
 * Off, and addressed to nobody, until the operator says otherwise. A feature
 * that emails other people must not do so because someone upgraded Keelarr.
 */
export const SECTION_IDS = Object.freeze(["hero", "newMovies", "newTv", "continueWatching", "comingUp", "leavingSoon", "stats"]);
export const CADENCES = Object.freeze(["weekly", "biweekly", "monthly"]);
export const SMTP_SECURITY = Object.freeze(["starttls", "tls", "none"]);

export const defaultNewsletterConfig = Object.freeze({
  enabled: false,
  cadence: "weekly",
  // 0 is Sunday, as in Date#getDay.
  day: 0,
  time: "09:00",
  serverName: "",
  accentColor: "#e3263b",
  adminNote: "",
  fromName: "",
  fromAddress: "",
  replyTo: "",
  smtpHost: "",
  smtpPort: 587,
  smtpSecurity: "starttls",
  smtpUser: "",
  // Where Keelarr is reachable from outside, for unsubscribe links. Empty means
  // the email says "reply to stop" instead of carrying a link that cannot work.
  publicUrl: "",
  // Where viewers reach Seerr, for the Request button and as the fallback for
  // a title Plex has no link for.
  seerrPublicUrl: "",
  sections: Object.freeze(Object.fromEntries(SECTION_IDS.map((id) => [id, true]))),
  maxItems: 8,
  // How far ahead "Leaving soon" looks into Maintainerr's removal queue.
  leavingSoonDays: 14,
  skipEmpty: true,
  // "chosen" until the operator picks "all": the first send goes to the people
  // they ticked, not to everyone who has ever signed in to Plex.
  recipientMode: "chosen",
  recipients: Object.freeze([])
});

const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/;

function text(value, max = 200) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
}

function url(value) {
  const candidate = text(value, 500).replace(/\/+$/, "");

  if (!candidate) {
    return "";
  }

  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? candidate : "";
  } catch {
    return "";
  }
}

function integer(value, { min, max, fallback }) {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric >= min && numeric <= max ? numeric : fallback;
}

export function normalizeNewsletterConfig(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const merged = { ...defaultNewsletterConfig, ...source };
  const time = parseClockTime(merged.time);
  const sections = source.sections && typeof source.sections === "object" ? source.sections : {};

  return {
    enabled: merged.enabled === true,
    cadence: CADENCES.includes(merged.cadence) ? merged.cadence : defaultNewsletterConfig.cadence,
    day: integer(merged.day, { min: 0, max: 6, fallback: defaultNewsletterConfig.day }),
    time: time ? formatClockTime(time) : defaultNewsletterConfig.time,
    serverName: text(merged.serverName, 60),
    accentColor: HEX_COLOUR.test(String(merged.accentColor)) ? String(merged.accentColor).toLowerCase() : defaultNewsletterConfig.accentColor,
    adminNote: text(merged.adminNote, 280),
    fromName: text(merged.fromName, 80),
    fromAddress: text(merged.fromAddress, 200),
    replyTo: text(merged.replyTo, 200),
    smtpHost: text(merged.smtpHost, 200),
    smtpPort: integer(merged.smtpPort, { min: 1, max: 65535, fallback: defaultNewsletterConfig.smtpPort }),
    smtpSecurity: SMTP_SECURITY.includes(merged.smtpSecurity) ? merged.smtpSecurity : defaultNewsletterConfig.smtpSecurity,
    smtpUser: text(merged.smtpUser, 200),
    publicUrl: url(merged.publicUrl),
    seerrPublicUrl: url(merged.seerrPublicUrl),
    sections: Object.fromEntries(SECTION_IDS.map((id) => [id, sections[id] !== false])),
    maxItems: integer(merged.maxItems, { min: 1, max: 20, fallback: defaultNewsletterConfig.maxItems }),
    leavingSoonDays: integer(merged.leavingSoonDays, { min: 1, max: 60, fallback: defaultNewsletterConfig.leavingSoonDays }),
    skipEmpty: merged.skipEmpty !== false,
    recipientMode: merged.recipientMode === "all" ? "all" : "chosen",
    recipients: Array.isArray(merged.recipients)
      ? [...new Set(merged.recipients.map((id) => text(id, 40)).filter(Boolean))]
      : []
  };
}

/** What stops a send before it starts. Empty means it can be attempted. */
export function findConfigProblems(config, { hasPassword }) {
  const problems = [];

  if (!config.smtpHost) {
    problems.push("Add an SMTP server.");
  }

  if (!/^[^\s@]+@[^\s@]+$/.test(config.fromAddress)) {
    problems.push("Add the address the email is sent from.");
  }

  if (config.smtpUser && !hasPassword) {
    problems.push("Add the SMTP password.");
  }

  return problems;
}

export function displayServerName(config) {
  return config.serverName || "Plex";
}

/* ------------------------------------------------------ viewer choices */

/**
 * What a viewer can choose for themselves on their preferences page.
 *
 * They can get it less often than the operator sends it, never more, and can
 * turn off sections the operator has on, never turn on one that is off.
 */
const CADENCE_DAYS = Object.freeze({ weekly: 7, biweekly: 14, monthly: 28 });

export function cadenceDays(cadence) {
  return CADENCE_DAYS[cadence] || CADENCE_DAYS.weekly;
}

/** The choices of frequency open to a viewer, given the operator's. */
export function viewerCadenceOptions(serverCadence) {
  return CADENCES.filter((cadence) => cadenceDays(cadence) >= cadenceDays(serverCadence));
}

export const SECTION_LABELS = Object.freeze({
  hero: "Top pick",
  newMovies: "New movies",
  newTv: "New on TV",
  continueWatching: "Continue watching",
  comingUp: "Coming up",
  leavingSoon: "Leaving soon",
  stats: "Your watching stats"
});

export function normalizeViewerPrefs(input = {}, config = defaultNewsletterConfig) {
  const source = input && typeof input === "object" ? input : {};
  const options = viewerCadenceOptions(config.cadence);
  const sections = source.sections && typeof source.sections === "object" ? source.sections : {};

  return {
    // Their own choice only when it is one they may make; otherwise the
    // server's, which is what an empty value means.
    cadence: options.includes(source.cadence) && source.cadence !== config.cadence ? source.cadence : "",
    sections: Object.fromEntries(SECTION_IDS.filter((id) => sections[id] === false).map((id) => [id, false]))
  };
}

/** The settings one viewer's email is built with: the operator's, narrowed by theirs. */
export function configForViewer(config, prefs) {
  const own = normalizeViewerPrefs(prefs, config);
  return {
    ...config,
    sections: Object.fromEntries(SECTION_IDS.map((id) => [id, config.sections[id] && own.sections[id] !== false]))
  };
}
