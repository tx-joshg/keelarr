import { localClockIn } from "../clock.js";
import { artworkUrl } from "../newsletter/sources.js";

/**
 * Every app's calendar, turned into one shape.
 *
 * Pure functions only: what Sonarr, Radarr, Lidarr and Maintainerr answered
 * goes in, events come out. Fetching lives in the service, so these can be
 * tested against recorded payloads and reused by the newsletter.
 *
 * An event:
 *   id        stable across reloads, so an open card survives a refresh
 *   source    sonarr | radarr | lidarr | maintainerr | keelarr
 *   kind      episode | movie | album | leaving | update | newsletter
 *   title     the show, movie, artist or job
 *   subtitle  the episode, release type, album or detail
 *   start     ISO instant. For all-day events, midnight UTC of `day`
 *   day       YYYY-MM-DD in the controller's time zone; what the grid uses
 *   allDay    true when only the date is known
 *   status    downloaded | airing | aired | missing | upcoming | leaving | scheduled
 *   tags      premiere, finale, series-premiere, cinema, digital, physical
 *   poster    a public artwork URL, or null
 *   link      { service, path } to open the title in its own app
 *   actions   what the card may offer: search, keep
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// An episode that aired this long ago with no file is missing rather than
// still importing.
export const MISSING_GRACE_MS = 60 * MINUTE_MS;

export const RADARR_RELEASES = Object.freeze({
  cinema: { field: "inCinemas", label: "In cinemas" },
  digital: { field: "digitalRelease", label: "Digital release" },
  physical: { field: "physicalRelease", label: "Physical release" }
});

export function dayKeyIn(tz, epochMs) {
  return localClockIn(tz, epochMs).dayKey;
}

/** A date-only value ("2026-12-08" or "2026-12-08T00:00:00Z") as its date. */
function dateOnly(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || ""));
  return match ? match[1] : null;
}

function within(day, range) {
  return Boolean(day) && (!range?.start || day >= range.start) && (!range?.end || day <= range.end);
}

function pad(value) {
  return String(value).padStart(2, "0");
}

/* ------------------------------------------------------------------ Sonarr */

export function episodeStatus(episode, now) {
  const start = Date.parse(episode?.airDateUtc);
  const runtime = Number(episode?.runtime || episode?.series?.runtime) || 30;
  const end = start + runtime * MINUTE_MS;

  if (episode?.hasFile) return "downloaded";
  if (!Number.isFinite(start) || now < start) return "upcoming";
  if (now < end) return "airing";
  if (episode?.monitored !== false && now >= end + MISSING_GRACE_MS) return "missing";
  return "aired";
}

export function normalizeSonarrCalendar(episodes, { now, tz, range = null } = {}) {
  const events = [];

  for (const episode of Array.isArray(episodes) ? episodes : []) {
    const start = Date.parse(episode?.airDateUtc);

    if (!Number.isFinite(start)) continue;

    const day = dayKeyIn(tz, start);

    if (!within(day, range)) continue;

    const series = episode.series || {};
    const season = Number(episode.seasonNumber);
    const number = Number(episode.episodeNumber);
    const tags = [];

    if (number === 1 && season === 1) tags.push("series-premiere");
    else if (number === 1 && season > 0) tags.push("premiere");
    if (episode.finaleType) tags.push("finale");

    const finaleLabel = episode.finaleType === "series" ? "Series finale" : episode.finaleType === "midseason" ? "Midseason finale" : episode.finaleType ? "Season finale" : null;
    const premiereLabel = tags.includes("series-premiere") ? "Series premiere" : tags.includes("premiere") ? "Season premiere" : null;

    events.push({
      id: `sonarr:episode:${episode.id}`,
      source: "sonarr",
      kind: "episode",
      title: String(series.title || "Unknown show"),
      subtitle: `S${season} E${number}${episode.title ? ` · ${episode.title}` : ""}`,
      start: new Date(start).toISOString(),
      day,
      allDay: false,
      runtime: Number(episode.runtime || series.runtime) || null,
      status: episodeStatus(episode, now),
      monitored: episode.monitored !== false,
      tags,
      note: finaleLabel || premiereLabel,
      network: series.network || null,
      overview: String(episode.overview || series.overview || "").slice(0, 600),
      poster: artworkUrl(series.images, "poster", 342),
      backdrop: artworkUrl(series.images, "fanart", 780),
      ids: { seriesId: series.id ?? episode.seriesId ?? null, tvdbId: series.tvdbId || null, tmdbId: series.tmdbId || null },
      episodeIds: [episode.id],
      link: series.titleSlug ? { service: "sonarr", path: `/series/${encodeURIComponent(series.titleSlug)}` } : null,
      actions: ["search"]
    });
  }

  return events;
}

/**
 * Three or more episodes of one show on one day become one event, so a
 * season dropped at once is a line, not a column.
 */
export function foldSeasonDrops(events, { min = 3 } = {}) {
  const groups = new Map();
  const result = [];

  for (const event of events) {
    if (event.kind !== "episode" || event.ids?.seriesId == null) {
      result.push(event);
      continue;
    }

    const key = `${event.ids.seriesId}|${event.day}`;
    const group = groups.get(key);

    if (group) group.push(event);
    else {
      const fresh = [event];
      groups.set(key, fresh);
      result.push(fresh);
    }
  }

  return result.flatMap((entry) => {
    if (!Array.isArray(entry)) return [entry];
    if (entry.length < min) return entry;

    const sorted = [...entry].sort((a, b) => a.start.localeCompare(b.start) || a.subtitle.localeCompare(b.subtitle, undefined, { numeric: true }));
    const first = sorted[0];
    const statuses = new Set(sorted.map((item) => item.status));
    const status = statuses.size === 1
      ? first.status
      : statuses.has("missing") ? "missing" : statuses.has("airing") ? "airing" : statuses.has("upcoming") ? "upcoming" : "aired";

    return [{
      ...first,
      id: `sonarr:drop:${first.ids.seriesId}:${first.day}`,
      subtitle: `${sorted.length} episodes · ${sorted[0].subtitle.split(" · ")[0]} to ${sorted[sorted.length - 1].subtitle.split(" · ")[0]}`,
      status,
      tags: [...new Set(sorted.flatMap((item) => item.tags))],
      note: sorted.map((item) => item.note).find(Boolean) || null,
      episodeIds: sorted.flatMap((item) => item.episodeIds),
      episodes: sorted.map((item) => ({ subtitle: item.subtitle, status: item.status })),
      folded: sorted.length
    }];
  });
}

/* ------------------------------------------------------------------ Radarr */

export function normalizeRadarrCalendar(movies, { now, tz, range = null, releases = { cinema: false, digital: true, physical: true } } = {}) {
  const events = [];
  const today = dayKeyIn(tz, now);

  for (const movie of Array.isArray(movies) ? movies : []) {
    // A digital and a physical release on the same day are one entry.
    const byDay = new Map();

    for (const [type, release] of Object.entries(RADARR_RELEASES)) {
      if (!releases?.[type]) continue;

      const day = dateOnly(movie?.[release.field]);

      if (!within(day, range)) continue;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(type);
    }

    for (const [day, types] of byDay) {
      let status = "upcoming";
      if (movie.hasFile) status = "downloaded";
      else if (types.some((type) => type !== "cinema") && day <= today && movie.monitored !== false) status = "missing";

      const labels = types.map((type) => RADARR_RELEASES[type].label.replace(/ release$/, ""));
      const label = types.length === 1
        ? RADARR_RELEASES[types[0]].label
        : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1].toLowerCase()} release`;

      events.push({
        id: `radarr:movie:${movie.id}:${types.join("+")}`,
        source: "radarr",
        kind: "movie",
        title: String(movie.title || "Unknown movie"),
        subtitle: `${label}${movie.year ? ` · ${movie.year}` : ""}`,
        start: `${day}T00:00:00.000Z`,
        day,
        allDay: true,
        runtime: Number(movie.runtime) || null,
        status,
        monitored: movie.monitored !== false,
        tags: types,
        note: null,
        network: movie.studio || null,
        overview: String(movie.overview || "").slice(0, 600),
        poster: artworkUrl(movie.images, "poster", 342),
        backdrop: artworkUrl(movie.images, "fanart", 780),
        ids: { movieId: movie.id, tmdbId: movie.tmdbId || null },
        movieIds: [movie.id],
        link: movie.titleSlug ? { service: "radarr", path: `/movie/${encodeURIComponent(movie.titleSlug)}` } : null,
        actions: ["search"]
      });
    }
  }

  return events;
}

/* ------------------------------------------------------------------ Lidarr */

export function normalizeLidarrCalendar(albums, { now, tz, range = null } = {}) {
  const today = dayKeyIn(tz, now);
  const events = [];

  for (const album of Array.isArray(albums) ? albums : []) {
    const day = dateOnly(album?.releaseDate);

    if (!within(day, range)) continue;

    const stats = album.statistics || {};
    const have = Number(stats.trackFileCount) || 0;
    const total = Number(stats.trackCount ?? stats.totalTrackCount) || 0;
    let status = "upcoming";
    if (total > 0 && have >= total) status = "downloaded";
    else if (day <= today && album.monitored !== false) status = "missing";

    const artist = album.artist || {};

    events.push({
      id: `lidarr:album:${album.id}`,
      source: "lidarr",
      kind: "album",
      title: String(artist.artistName || "Unknown artist"),
      subtitle: String(album.title || "Album") + (album.albumType && album.albumType !== "Album" ? ` · ${album.albumType}` : ""),
      start: `${day}T00:00:00.000Z`,
      day,
      allDay: true,
      runtime: null,
      status,
      monitored: album.monitored !== false,
      tags: [],
      note: total ? `${have} of ${total} tracks` : null,
      network: null,
      overview: String(album.overview || "").slice(0, 600),
      poster: artworkUrl(album.images, "cover", 342) || artworkUrl(artist.images, "poster", 342),
      backdrop: artworkUrl(artist.images, "fanart", 780),
      ids: { albumId: album.id, artistId: artist.id ?? album.artistId ?? null },
      albumIds: [album.id],
      link: artist.foreignArtistId ? { service: "lidarr", path: `/artist/${encodeURIComponent(artist.foreignArtistId)}` } : null,
      actions: ["search"]
    });
  }

  return events;
}

/* ------------------------------------------------------------- Maintainerr */

// Maintainerr's ServarrAction values that take the files away. See
// removingCollections in the newsletter's sources.
const REMOVING_ACTIONS = new Set([0, 1, 2, 5]);

/**
 * The day each title in a removing collection goes. Named from Radarr and
 * Sonarr's libraries, since Maintainerr's own records carry ids, not titles.
 * Each one keeps the collection and media-server id that Keep needs.
 */
export function normalizeMaintainerrCalendar({ collections = [], mediaByCollection = new Map(), movies = [], series = [], now, tz, range = null } = {}) {
  const byTmdbMovie = new Map((Array.isArray(movies) ? movies : []).filter((movie) => movie?.tmdbId).map((movie) => [Number(movie.tmdbId), movie]));
  const seriesList = Array.isArray(series) ? series : [];
  const byTvdb = new Map(seriesList.filter((show) => show?.tvdbId).map((show) => [Number(show.tvdbId), show]));
  const byTmdbShow = new Map(seriesList.filter((show) => show?.tmdbId).map((show) => [Number(show.tmdbId), show]));
  const events = new Map();
  const byKey = new Map();

  for (const collection of Array.isArray(collections) ? collections : []) {
    if (!collection || collection.isActive === false) continue;
    if (!REMOVING_ACTIONS.has(Number(collection.arrAction ?? 0))) continue;
    if (collection.deleteAfterDays === null || !Number.isFinite(Number(collection.deleteAfterDays))) continue;

    const isMovie = collection.type === "movie";

    for (const media of mediaByCollection.get(collection.id) || []) {
      const added = Date.parse(media?.addDate);

      if (!Number.isFinite(added)) continue;

      // Overdue titles go on the next run, which is today at the earliest.
      const leavesAt = Math.max(added + Number(collection.deleteAfterDays) * DAY_MS, now);
      const day = dayKeyIn(tz, leavesAt);

      if (!within(day, range)) continue;

      const source = isMovie
        ? byTmdbMovie.get(Number(media.tmdbId))
        : byTvdb.get(Number(media.tvdbId)) || byTmdbShow.get(Number(media.tmdbId));

      if (!source) continue;

      const id = `maintainerr:${collection.id}:${media.mediaServerId ?? media.id}`;
      const key = `${isMovie ? "movie" : "show"}:${source.id}`;
      const existing = byKey.get(key);

      if (existing && existing.start <= new Date(leavesAt).toISOString()) continue;
      if (existing) events.delete(existing.id);

      events.set(id, {
        id,
        source: "maintainerr",
        kind: "leaving",
        title: String(source.title || ""),
        subtitle: `Leaving · ${String(collection.title || "Maintainerr")}`,
        start: new Date(leavesAt).toISOString(),
        day,
        allDay: true,
        runtime: null,
        status: "leaving",
        monitored: true,
        tags: [isMovie ? "movie" : collection.type === "show" ? "show" : "part"],
        note: collection.type !== "movie" && collection.type !== "show" ? "Some episodes" : null,
        network: null,
        overview: String(source.overview || "").slice(0, 600),
        poster: artworkUrl(source.images, "poster", 342),
        backdrop: artworkUrl(source.images, "fanart", 780),
        ids: {
          key: `${isMovie ? "movie" : "show"}:${source.id}`,
          tmdbId: source.tmdbId || null,
          tvdbId: source.tvdbId || null,
          collectionId: collection.id,
          mediaServerId: media.mediaServerId != null ? String(media.mediaServerId) : null
        },
        link: { service: "maintainerr", path: `/collections` },
        actions: media.mediaServerId != null ? ["keep"] : []
      });
      byKey.set(key, events.get(id));
    }
  }

  return [...events.values()];
}

/** One title of a folded Maintainerr day, shaped as its own event for lookups. */
export function leavingItemEvent(item) {
  return { kind: "leaving", tags: [item.kind || "movie"], ids: { tmdbId: item.tmdbId || null, tvdbId: item.tvdbId || null } };
}

/**
 * Many titles from one collection leaving on the same day are one entry,
 * which lists them and keeps each one on its own. A big collection can put
 * hundreds of titles on one day, and a chip each would bury the grid.
 */
export function foldLeaving(events, { min = 5 } = {}) {
  const groups = new Map();
  const result = [];

  for (const event of events) {
    if (event.kind !== "leaving" || event.ids?.collectionId == null) {
      result.push(event);
      continue;
    }

    const key = `${event.ids.collectionId}|${event.day}`;
    const group = groups.get(key);

    if (group) group.push(event);
    else {
      const fresh = [event];
      groups.set(key, fresh);
      result.push(fresh);
    }
  }

  return result.flatMap((entry) => {
    if (!Array.isArray(entry)) return [entry];
    if (entry.length < min) return entry;

    const sorted = [...entry].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
    const first = sorted[0];
    const collection = first.subtitle.replace(/^Leaving · /, "");
    const partial = sorted.filter((item) => item.note);

    return [{
      ...first,
      id: `maintainerr:batch:${first.ids.collectionId}:${first.day}`,
      title: collection,
      subtitle: `${sorted.length} titles leaving`,
      start: sorted.map((item) => item.start).sort()[0],
      // Episode-level rules take only some episodes; say so, since Keep reads
      // differently for a whole show and for part of one.
      note: partial.length === sorted.length ? "Some episodes of each" : partial.length ? `Some episodes, for ${partial.length} of these` : null,
      overview: "",
      poster: null,
      backdrop: null,
      ids: { collectionId: first.ids.collectionId },
      items: sorted.map((item) => ({
        title: item.title,
        mediaServerId: item.ids.mediaServerId,
        kind: item.tags[0] || null,
        tmdbId: item.ids.tmdbId || null,
        tvdbId: item.ids.tvdbId || null,
        note: item.note || null
      })),
      actions: [],
      folded: sorted.length,
      foldedLabel: `${sorted.length} titles`
    }];
  });
}

/* ----------------------------------------------------------------- Keelarr */

function daysBetween(start, end) {
  const days = [];
  const cursor = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);

  while (cursor <= last && days.length < 400) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return days;
}

/**
 * Keelarr's own dates: the daily install window, when any app has
 * auto-update on, and each newsletter send. Both are shown as times in the
 * controller's zone, written as the zone's wall clock.
 */
export function keelarrScheduleEvents({ settings = {}, newsletter = null, range, now, nextNewsletterAt = null, newsletterAts = null, cadenceDays = 7 } = {}) {
  const events = [];
  const tz = settings.tz || "UTC";
  const autoApps = Object.values(settings.services || {})
    .filter((service) => service?.autoUpdate === true && (settings.selectedServiceIds || []).includes(service.id))
    .map((service) => service.name || service.id);

  if (settings.autoUpdateEnabled === true && autoApps.length && range?.start && range?.end) {
    const [hour, minute] = String(settings.autoUpdateTime || "03:00").split(":").map(Number);

    for (const day of daysBetween(range.start, range.end)) {
      events.push({
        id: `keelarr:update:${day}`,
        source: "keelarr",
        kind: "update",
        title: "App updates",
        subtitle: autoApps.length > 3 ? `${autoApps.slice(0, 3).join(", ")} and ${autoApps.length - 3} more` : autoApps.join(", "),
        start: `${day}T${pad(hour)}:${pad(minute)}:00`,
        day,
        allDay: false,
        wallClock: true,
        status: "scheduled",
        monitored: true,
        tags: [],
        note: "Installs any update found, then checks the app came back",
        poster: null,
        backdrop: null,
        ids: {},
        link: null,
        actions: []
      });
    }
  }

  if (newsletter?.enabled && (newsletterAts?.length || nextNewsletterAt) && range?.end) {
    // The scheduler's own sends when given; otherwise step by the cadence.
    const listed = Array.isArray(newsletterAts) ? newsletterAts.map((value) => Date.parse(value)) : null;
    let at = listed ? listed[0] : Date.parse(nextNewsletterAt);
    let guard = 0;

    while (Number.isFinite(at) && guard < 120) {
      const day = dayKeyIn(tz, at);
      if (day > range.end) break;

      if (within(day, range)) {
        const local = localClockIn(tz, at);
        events.push({
          id: `keelarr:newsletter:${day}`,
          source: "keelarr",
          kind: "newsletter",
          title: "Newsletter goes out",
          subtitle: newsletter.recipientMode === "all" ? "To every viewer" : `To ${newsletter.recipients?.length || 0} chosen viewer${newsletter.recipients?.length === 1 ? "" : "s"}`,
          start: `${day}T${pad(local.hour)}:${pad(local.minute)}:00`,
          day,
          allDay: false,
          wallClock: true,
          status: "scheduled",
          monitored: true,
          tags: [],
          note: null,
          poster: null,
          backdrop: null,
          ids: {},
          link: null,
          actions: []
        });
      }

      guard += 1;
      at = listed ? listed[guard] : at + cadenceDays * DAY_MS;
    }
  }

  return events.filter((event) => event.kind !== "update" || event.day >= dayKeyIn(tz, now));
}

/* -------------------------------------------------------------------- Seerr */

function requesterName(user) {
  return String(user?.displayName || user?.plexUsername || user?.username || user?.jellyfinUsername || user?.email || "").trim() || null;
}

/** Who asked for each title, keyed the way events carry their ids. */
export function indexRequesters(requestsData) {
  const index = new Map();
  const add = (key, name) => {
    if (!key || !name) return;
    const names = index.get(key) || [];
    if (!names.includes(name)) names.push(name);
    index.set(key, names);
  };

  for (const request of Array.isArray(requestsData?.results) ? requestsData.results : []) {
    const name = requesterName(request?.requestedBy);

    if (request?.type === "movie") add(request.media?.tmdbId ? `movie:tmdb:${request.media.tmdbId}` : null, name);

    if (request?.type === "tv") {
      add(request.media?.tvdbId ? `tv:tvdb:${request.media.tvdbId}` : null, name);
      add(request.media?.tmdbId ? `tv:tmdb:${request.media.tmdbId}` : null, name);
    }
  }

  return index;
}

export function requestersFor(event, index) {
  if (!index?.size) return [];

  // A folded Maintainerr day: whoever asked for any title in it.
  if (Array.isArray(event.items)) {
    return [...new Set(event.items.flatMap((item) => requestersFor(leavingItemEvent(item), index)))];
  }

  const ids = event.ids || {};
  const keys = event.kind === "movie" || (event.kind === "leaving" && event.tags?.includes("movie"))
    ? [ids.tmdbId && `movie:tmdb:${ids.tmdbId}`]
    : [ids.tvdbId && `tv:tvdb:${ids.tvdbId}`, ids.tmdbId && `tv:tmdb:${ids.tmdbId}`];

  return [...new Set(keys.filter(Boolean).flatMap((key) => index.get(key) || []))];
}

/* -------------------------------------------------------------------- all */

const SOURCE_ORDER = { sonarr: 0, radarr: 1, lidarr: 2, maintainerr: 3, keelarr: 4 };

export function sortEvents(events) {
  return [...events].sort((a, b) =>
    a.day.localeCompare(b.day)
    || Number(a.source === "keelarr") - Number(b.source === "keelarr")
    || Number(!a.allDay) - Number(!b.allDay)
    || String(a.start).localeCompare(String(b.start))
    || (SOURCE_ORDER[a.source] ?? 9) - (SOURCE_ORDER[b.source] ?? 9)
    || a.title.localeCompare(b.title));
}

export function isDayKey(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** The UTC instants that safely cover a range of local days in any zone. */
export function rangeInstants(range) {
  return {
    from: new Date(Date.parse(`${range.start}T00:00:00Z`) - DAY_MS).toISOString(),
    to: new Date(Date.parse(`${range.end}T00:00:00Z`) + 2 * DAY_MS).toISOString()
  };
}
