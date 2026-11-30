/**
 * The calendar's settings: which apps feed it, which movie dates count, how
 * it opens, and whether the subscribable feed is on.
 */
export const CALENDAR_SOURCES = Object.freeze(["sonarr", "radarr", "lidarr", "maintainerr", "keelarr"]);
export const CALENDAR_VIEWS = Object.freeze(["month", "week", "agenda"]);

export const defaultCalendarConfig = Object.freeze({
  sources: Object.freeze(Object.fromEntries(CALENDAR_SOURCES.map((id) => [id, true]))),
  // Cinema dates fill the grid with films nobody can watch at home yet.
  radarrReleases: Object.freeze({ cinema: false, digital: true, physical: true }),
  // 0 is Sunday, as in Date#getDay.
  weekStart: 0,
  defaultView: "month",
  showUnmonitored: false,
  foldSeasonDrops: true,
  requestedOnly: false,
  // Off until turned on: a link that works without the password is the
  // operator's choice to make.
  feedEnabled: false,
  feedPastDays: 7,
  feedFutureDays: 60
});

function integer(value, { min, max, fallback }) {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric >= min && numeric <= max ? numeric : fallback;
}

export function normalizeCalendarConfig(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const sources = source.sources && typeof source.sources === "object" ? source.sources : {};
  const releases = source.radarrReleases && typeof source.radarrReleases === "object" ? source.radarrReleases : {};
  const defaults = defaultCalendarConfig;

  return {
    sources: Object.fromEntries(CALENDAR_SOURCES.map((id) => [id, sources[id] !== false])),
    radarrReleases: Object.fromEntries(Object.keys(defaults.radarrReleases).map((type) => [
      type,
      typeof releases[type] === "boolean" ? releases[type] : defaults.radarrReleases[type]
    ])),
    weekStart: source.weekStart === 1 || source.weekStart === "1" ? 1 : 0,
    defaultView: CALENDAR_VIEWS.includes(source.defaultView) ? source.defaultView : defaults.defaultView,
    showUnmonitored: source.showUnmonitored === true,
    foldSeasonDrops: source.foldSeasonDrops !== false,
    requestedOnly: source.requestedOnly === true,
    feedEnabled: source.feedEnabled === true,
    feedPastDays: integer(source.feedPastDays, { min: 0, max: 60, fallback: defaults.feedPastDays }),
    feedFutureDays: integer(source.feedFutureDays, { min: 7, max: 365, fallback: defaults.feedFutureDays })
  };
}
