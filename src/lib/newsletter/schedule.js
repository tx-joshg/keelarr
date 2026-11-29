import { localClockIn, parseClockTime } from "../clock.js";

// The same thirty minutes the install window gets, for the same reason: long
// enough to outlast a job running at that minute.
export const NEWSLETTER_TOLERANCE_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

function weekdayOf(dayKey) {
  return new Date(`${dayKey}T00:00:00Z`).getUTCDay();
}

/**
 * Whether this cadence wants a send on this local day.
 *
 * Every two weeks counts from the last run rather than from a fixed epoch, so
 * turning the newsletter on means "starting this week". Monthly is the first
 * chosen weekday of the month.
 */
function cadenceAllows(config, dayKey, lastRunAt, now) {
  if (config.cadence === "monthly") {
    return Number(dayKey.slice(8, 10)) <= 7;
  }

  if (config.cadence === "biweekly" && lastRunAt) {
    const last = Date.parse(lastRunAt);
    return !Number.isFinite(last) || now - last >= 13 * DAY_MS;
  }

  return true;
}

/**
 * Whether the send window is open now and unused.
 *
 * Keyed by the local date the window opened on, so it fires once. A window
 * missed because the controller was down is not caught up at boot: each
 * viewer's own "since your last email" means nothing is lost, it just arrives
 * in the next one.
 */
export function decideNewsletterRun({ now, config, tz, state, toleranceMs = NEWSLETTER_TOLERANCE_MS }) {
  if (config?.enabled !== true) {
    return { run: false, reason: "disabled" };
  }

  const target = parseClockTime(config.time);

  if (!target) {
    return { run: false, reason: "invalid-time" };
  }

  const local = localClockIn(tz, now);
  const offset = local.hour * 60 + local.minute - (target.hour * 60 + target.minute);
  const windowKey = local.dayKey;

  if (weekdayOf(local.dayKey) !== config.day || offset < 0 || offset >= toleranceMs / 60_000) {
    return { run: false, reason: "outside-window", windowKey };
  }

  if (state?.lastWindowKey === windowKey) {
    return { run: false, reason: "already-ran", windowKey };
  }

  if (!cadenceAllows(config, local.dayKey, state?.lastRunAt, now)) {
    return { run: false, reason: "not-this-week", windowKey };
  }

  return { run: true, windowKey };
}

/**
 * The next instant a send is due, for the settings page. Walks forward a day
 * at a time from the local clock, so like the install window it can be an hour
 * out across a daylight-saving change.
 */
export function describeNextNewsletter({ now, config, tz, state }) {
  if (config?.enabled !== true) {
    return null;
  }

  const target = parseClockTime(config.time);

  if (!target) {
    return null;
  }

  const local = localClockIn(tz, now);
  const minutesToday = local.hour * 60 + local.minute;
  const todayStart = now - minutesToday * 60_000 - (now % 60_000);

  for (let days = 0; days <= 62; days += 1) {
    const candidate = todayStart + days * DAY_MS + (target.hour * 60 + target.minute) * 60_000;
    const dayKey = localClockIn(tz, candidate).dayKey;

    if (candidate + NEWSLETTER_TOLERANCE_MS <= now || weekdayOf(dayKey) !== config.day) {
      continue;
    }

    if (state?.lastWindowKey === dayKey) {
      continue;
    }

    if (cadenceAllows(config, dayKey, state?.lastRunAt, candidate)) {
      return new Date(Math.max(candidate, now)).toISOString();
    }
  }

  return null;
}
