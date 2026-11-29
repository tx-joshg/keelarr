import { arrRequest } from "../wiring/app-clients.js";

/**
 * Everything the newsletter reads from other apps, and nothing it writes.
 *
 * Each call returns `{ ok, data, error }` rather than throwing, like the wiring
 * clients, so one app being down costs the section that needs it rather than
 * the whole send. Normalising lives here too, as pure functions, so the shapes
 * the rest of the newsletter sees are ours and not four upstream projects'.
 */

const TIMEOUT_MS = 20_000;

/* ----------------------------------------------------------------- Tautulli */

/**
 * Tautulli keeps its API key in config.ini, under [General], and only answers
 * API calls when `api_enabled` is on — which is its default, but can be off.
 */
export function parseTautulliConfig(text) {
  const source = String(text || "");
  const key = source.match(/^\s*api_key\s*=\s*"?([0-9a-zA-Z]{16,64})"?\s*$/m)?.[1] || null;
  const enabledMatch = source.match(/^\s*api_enabled\s*=\s*"?(\d)"?\s*$/m);

  return {
    apiKey: key,
    apiEnabled: enabledMatch ? enabledMatch[1] === "1" : true
  };
}

/**
 * Tautulli takes its key only as a query parameter. That puts it in Tautulli's
 * own access log, which is Tautulli's choice to make; it never reaches ours,
 * because error messages here are built from the status, not the URL.
 */
export async function tautulliRequest(baseUrl, apiKey, cmd, params = {}, { timeoutMs = TIMEOUT_MS } = {}) {
  const query = new URLSearchParams({ apikey: apiKey, cmd, ...params });

  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, "")}/api/v2?${query}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      return { ok: false, data: null, error: response.status === 401 ? "Tautulli rejected the API key." : `Tautulli answered ${response.status}.` };
    }

    const payload = await response.json().catch(() => null);
    const body = payload?.response;

    if (body?.result !== "success") {
      return { ok: false, data: null, error: body?.message ? `Tautulli: ${String(body.message).slice(0, 200)}` : "Tautulli did not answer." };
    }

    return { ok: true, data: body.data, error: null };
  } catch (error) {
    return { ok: false, data: null, error: error.name === "TimeoutError" ? `Tautulli gave no answer within ${timeoutMs / 1000}s.` : error.message };
  }
}

export const tautulliApi = {
  users: (base, key) => tautulliRequest(base, key, "get_users"),
  serverInfo: (base, key) => tautulliRequest(base, key, "get_server_info"),
  history: (base, key, userId, after) => tautulliRequest(base, key, "get_history", {
    user_id: String(userId),
    after,
    length: "2000",
    order_column: "date",
    order_dir: "desc"
  }),
  watchStats: (base, key, userId) => tautulliRequest(base, key, "get_user_watch_time_stats", {
    user_id: String(userId),
    query_days: "90,180,0"
  }),
  recentlyAdded: (base, key, count = 200) => tautulliRequest(base, key, "get_recently_added", { count: String(count) }),
  // Every movie they ever played, for "have they finished it" beyond the
  // 90 days the rest of the email looks at.
  movieHistory: (base, key, userId) => tautulliRequest(base, key, "get_history", {
    user_id: String(userId),
    media_type: "movie",
    length: "5000",
    order_column: "date",
    order_dir: "desc"
  })
};

/**
 * Plex accounts that can receive an email. Tautulli's "Local" user (id 0) is
 * the server itself, and a user Tautulli has marked inactive has been removed
 * from the server.
 */
export function normalizeTautulliUsers(data) {
  const list = Array.isArray(data) ? data : [];

  return list
    .filter((user) => user && Number(user.user_id) > 0 && user.is_active !== 0 && user.is_active !== "0")
    .map((user) => ({
      id: String(user.user_id),
      username: String(user.username || ""),
      name: String(user.friendly_name || user.username || "").trim() || `User ${user.user_id}`,
      email: /^[^\s@]+@[^\s@]+$/.test(String(user.email || "").trim()) ? String(user.email).trim() : null
    }));
}

export function normalizeHistory(data) {
  const rows = Array.isArray(data?.data) ? data.data : [];

  return rows
    .filter((row) => row && (row.media_type === "movie" || row.media_type === "episode"))
    .map((row) => ({
      at: Number(row.date || row.started) * 1000,
      ratingKey: String(row.rating_key || ""),
      showKey: row.grandparent_rating_key ? String(row.grandparent_rating_key) : null,
      kind: row.media_type === "movie" ? "movie" : "episode",
      title: String(row.title || ""),
      show: row.media_type === "episode" ? String(row.grandparent_title || "") : null,
      season: row.parent_media_index === "" || row.parent_media_index == null ? null : Number(row.parent_media_index),
      episode: row.media_index === "" || row.media_index == null ? null : Number(row.media_index),
      year: row.year ? Number(row.year) : null,
      percent: Number(row.percent_complete) || 0,
      watched: Number(row.watched_status) >= 1,
      seconds: Number(row.play_duration ?? row.duration) || 0
    }))
    .filter((row) => Number.isFinite(row.at) && row.ratingKey);
}

export function normalizeWatchStats(data) {
  const list = Array.isArray(data) ? data : [];
  const pick = (days) => {
    const entry = list.find((item) => Number(item?.query_days) === days);
    return { seconds: Number(entry?.total_time) || 0, plays: Number(entry?.total_plays) || 0 };
  };

  return { last90: pick(90), last180: pick(180), allTime: pick(0) };
}

export function normalizeRecentlyAdded(data) {
  const list = Array.isArray(data?.recently_added) ? data.recently_added : [];

  return list.map((item) => ({
    kind: item.media_type,
    ratingKey: String(item.rating_key || ""),
    // The show's own key, wherever this entry sits under it: a show is its own
    // key, a season's parent is the show, an episode's grandparent is.
    showKey: item.media_type === "show"
      ? String(item.rating_key || "")
      : item.media_type === "season"
        ? (item.parent_rating_key ? String(item.parent_rating_key) : null)
        : (item.grandparent_rating_key ? String(item.grandparent_rating_key) : null),
    title: String(item.title || ""),
    show: item.media_type === "show"
      ? String(item.title || "")
      : String(item.media_type === "season" ? item.parent_title || "" : item.grandparent_title || "") || null,
    year: item.year ? Number(item.year) : null
  }));
}

/* -------------------------------------------------------------------- Seerr */

export const seerrApi = {
  users: (base, key) => arrRequest(base, key, { path: "/api/v1/user?take=1000&skip=0", timeoutMs: TIMEOUT_MS }),
  requests: (base, key) => arrRequest(base, key, { path: "/api/v1/request?take=1000&skip=0&filter=all&sort=added", timeoutMs: TIMEOUT_MS })
};

/**
 * Which titles each Plex account asked for, keyed by Plex user id so it lines
 * up with Tautulli. Seerr knows a Plex user's id as `plexId`.
 */
export function requestsByPlexUser(usersData, requestsData) {
  const users = Array.isArray(usersData?.results) ? usersData.results : [];
  const plexIdBySeerrId = new Map(users.filter((user) => user?.plexId).map((user) => [user.id, String(user.plexId)]));
  const result = new Map();

  for (const request of Array.isArray(requestsData?.results) ? requestsData.results : []) {
    const plexId = plexIdBySeerrId.get(request?.requestedBy?.id) || (request?.requestedBy?.plexId ? String(request.requestedBy.plexId) : null);

    if (!plexId) {
      continue;
    }

    const keys = result.get(plexId) || new Set();

    if (request.type === "movie" && request.media?.tmdbId) {
      keys.add(`movie:${request.media.tmdbId}`);
    }

    if (request.type === "tv") {
      if (request.media?.tvdbId) {
        keys.add(`tv:tvdb:${request.media.tvdbId}`);
      }

      if (request.media?.tmdbId) {
        keys.add(`tv:tmdb:${request.media.tmdbId}`);
      }
    }

    result.set(plexId, keys);
  }

  return result;
}

/* ---------------------------------------------------------- Radarr / Sonarr */

export const libraryApi = {
  movieHistory: (base, key, since) => arrRequest(base, key, {
    path: `/api/v3/history/since?date=${encodeURIComponent(since)}&includeMovie=true`,
    timeoutMs: TIMEOUT_MS
  }),
  episodeHistory: (base, key, since) => arrRequest(base, key, {
    path: `/api/v3/history/since?date=${encodeURIComponent(since)}&includeSeries=true&includeEpisode=true`,
    timeoutMs: TIMEOUT_MS
  }),
  movies: (base, key) => arrRequest(base, key, { path: "/api/v3/movie", timeoutMs: 60_000 }),
  series: (base, key) => arrRequest(base, key, { path: "/api/v3/series", timeoutMs: 60_000 }),
  episodes: (base, key, seriesId) => arrRequest(base, key, { path: `/api/v3/episode?seriesId=${encodeURIComponent(seriesId)}`, timeoutMs: TIMEOUT_MS })
};

/**
 * A public artwork URL at a size an email can afford.
 *
 * Radarr and Sonarr keep each title's TMDB or TheTVDB address in `remoteUrl`,
 * so the email loads art from those CDNs and never from the NAS. TMDB serves
 * the original upload by default, which can be several megabytes.
 */
export function artworkUrl(images, coverType, width) {
  const image = (Array.isArray(images) ? images : []).find((item) => item?.coverType === coverType && item.remoteUrl);

  if (!image) {
    return null;
  }

  const remote = String(image.remoteUrl);

  if (!/^https:\/\//.test(remote)) {
    return null;
  }

  return remote.replace("/t/p/original/", `/t/p/w${width}/`);
}

/**
 * A title reduced to what Plex, Radarr and Sonarr agree on: letters and
 * digits in any script, with accents and punctuation dropped. A title with
 * none of either keeps its own text rather than collapsing to the same empty
 * key as every other one.
 */
export function titleKey(title, year = null) {
  const raw = String(title || "").trim().toLowerCase();
  const base = raw.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^\p{L}\p{N}]+/gu, "") || (raw ? `raw:${raw}` : "");
  return year ? `${base}:${year}` : base;
}

/**
 * Recognises upgrades. Swapping a file for a better copy is an import too, and
 * nobody wants "new this week" to mean "now in 4K". Radarr and Sonarr record
 * the file the upgrade replaced as deleted for reason "Upgrade", in the same
 * history and at the moment of the new import, so an import with such a
 * deletion beside it is the upgrade. The title's first arrival, earlier, is
 * still an arrival.
 */
const UPGRADE_PAIR_MS = 5 * 60 * 1000;

function upgradeDetector(records, idField) {
  const deletions = new Map();

  for (const record of records) {
    if (/FileDeleted$/.test(String(record?.eventType)) && String(record?.data?.reason) === "Upgrade") {
      const at = Date.parse(record.date);
      if (!Number.isFinite(at)) continue;
      const times = deletions.get(record[idField]) || [];
      times.push(at);
      deletions.set(record[idField], times);
    }
  }

  return (record) => {
    const at = Date.parse(record.date);
    return (deletions.get(record[idField]) || []).some((time) => Math.abs(time - at) <= UPGRADE_PAIR_MS);
  };
}

function isImport(record) {
  return String(record?.eventType) === "downloadFolderImported";
}

export function normalizeMovieImports(records) {
  const list = Array.isArray(records) ? records : [];
  const isUpgrade = upgradeDetector(list, "movieId");
  const movies = new Map();

  for (const record of list) {
    if (!isImport(record) || isUpgrade(record) || !record.movie) {
      continue;
    }

    const at = Date.parse(record.date);
    const existing = movies.get(record.movieId);

    if (existing && existing.importedAt >= at) {
      continue;
    }

    const movie = record.movie;
    movies.set(record.movieId, {
      kind: "movie",
      tmdbId: movie.tmdbId || null,
      title: String(movie.title || ""),
      year: movie.year || null,
      genres: Array.isArray(movie.genres) ? movie.genres : [],
      overview: String(movie.overview || ""),
      poster: artworkUrl(movie.images, "poster", 342),
      backdrop: artworkUrl(movie.images, "fanart", 780),
      importedAt: at
    });
  }

  return [...movies.values()].sort((a, b) => b.importedAt - a.importedAt);
}

export function normalizeEpisodeImports(records, { since = 0 } = {}) {
  const list = Array.isArray(records) ? records : [];
  const isUpgrade = upgradeDetector(list, "episodeId");
  const shows = new Map();

  for (const record of list) {
    if (!isImport(record) || isUpgrade(record) || !record.series || !record.episode) {
      continue;
    }

    const series = record.series;
    const at = Date.parse(record.date);
    const show = shows.get(record.seriesId) || {
      kind: "show",
      seriesId: record.seriesId,
      tvdbId: series.tvdbId || null,
      tmdbId: series.tmdbId || null,
      title: String(series.title || ""),
      year: series.year || null,
      genres: Array.isArray(series.genres) ? series.genres : [],
      overview: String(series.overview || ""),
      poster: artworkUrl(series.images, "poster", 342),
      backdrop: artworkUrl(series.images, "fanart", 780),
      isNewSeries: Number.isFinite(Date.parse(series.added)) && Date.parse(series.added) >= since,
      episodes: new Map(),
      importedAt: 0
    };

    const key = `${record.episode.seasonNumber}x${record.episode.episodeNumber}`;
    show.episodes.set(key, {
      season: Number(record.episode.seasonNumber),
      episode: Number(record.episode.episodeNumber),
      title: String(record.episode.title || ""),
      importedAt: at
    });
    show.importedAt = Math.max(show.importedAt, at);
    shows.set(record.seriesId, show);
  }

  return [...shows.values()]
    .map((show) => ({
      ...show,
      episodes: [...show.episodes.values()].sort((a, b) => a.season - b.season || a.episode - b.episode)
    }))
    .sort((a, b) => b.importedAt - a.importedAt);
}

/** Title → artwork and ids for the whole library, for things found by title. */
export function buildArtIndex(movies, series) {
  const index = new Map();

  for (const movie of Array.isArray(movies) ? movies : []) {
    const entry = {
      kind: "movie",
      tmdbId: movie.tmdbId || null,
      poster: artworkUrl(movie.images, "poster", 342),
      backdrop: artworkUrl(movie.images, "fanart", 780)
    };
    index.set(`movie:${titleKey(movie.title, movie.year)}`, entry);
    index.set(`movie:${titleKey(movie.title)}`, index.get(`movie:${titleKey(movie.title)}`) || entry);
  }

  for (const show of Array.isArray(series) ? series : []) {
    index.set(`show:${titleKey(show.title)}`, {
      kind: "show",
      seriesId: show.id,
      tvdbId: show.tvdbId || null,
      tmdbId: show.tmdbId || null,
      poster: artworkUrl(show.images, "poster", 342),
      backdrop: artworkUrl(show.images, "fanart", 780)
    });
  }

  return index;
}

/** The first episode after this one that Sonarr has a file for. */
export function findNextEpisode(episodes, season, episode) {
  return (Array.isArray(episodes) ? episodes : [])
    .filter((item) => item && item.hasFile && Number(item.seasonNumber) > 0)
    .map((item) => ({ season: Number(item.seasonNumber), episode: Number(item.episodeNumber), title: String(item.title || "") }))
    .filter((item) => item.season > season || (item.season === season && item.episode > episode))
    .sort((a, b) => a.season - b.season || a.episode - b.episode)[0] || null;
}

/* ---------------------------------------------------------- Maintainerr */

/**
 * Maintainerr's removal queue. It has no API key of its own (see the wiring
 * client), so none is sent.
 */
export const maintainerrNewsletterApi = {
  collections: (base) => arrRequest(base, "", { path: "/api/collections", timeoutMs: TIMEOUT_MS }),
  media: (base, collectionId) => arrRequest(base, "", { path: `/api/collections/media/?collectionId=${encodeURIComponent(collectionId)}`, timeoutMs: TIMEOUT_MS })
};

// Maintainerr's ServarrAction values that take the files away. UNMONITOR (3),
// DO_NOTHING (4), UNMONITOR_SHOW_IF_EMPTY (6) and CHANGE_QUALITY_PROFILE (7)
// leave the title watchable, so they are not "leaving".
const REMOVING_ACTIONS = new Set([0, 1, 2, 5]);

/** The collections whose members will be removed on a known day. */
export function removingCollections(data) {
  return (Array.isArray(data) ? data : []).filter((collection) =>
    collection
    && collection.isActive !== false
    && REMOVING_ACTIONS.has(Number(collection.arrAction ?? 0))
    && Number.isFinite(Number(collection.deleteAfterDays))
    && collection.deleteAfterDays !== null);
}

/**
 * Everything due to leave within `windowDays`, named from Radarr and Sonarr's
 * libraries (Maintainerr's own records carry ids, not titles). A title in two
 * collections counts once, at its earlier date. A title neither library knows
 * cannot be named, so it is left out.
 */
export function normalizeLeavingSoon({ collections = [], mediaByCollection = new Map(), movies = [], series = [], now, windowDays = 14 }) {
  const DAY = 24 * 60 * 60 * 1000;
  const byTmdbMovie = new Map((Array.isArray(movies) ? movies : []).filter((movie) => movie?.tmdbId).map((movie) => [Number(movie.tmdbId), movie]));
  const seriesList = Array.isArray(series) ? series : [];
  const byTvdb = new Map(seriesList.filter((show) => show?.tvdbId).map((show) => [Number(show.tvdbId), show]));
  const byTmdbShow = new Map(seriesList.filter((show) => show?.tmdbId).map((show) => [Number(show.tmdbId), show]));
  const items = new Map();

  for (const collection of collections) {
    const isMovie = collection.type === "movie";
    const isPlex = !collection.mediaServerType || collection.mediaServerType === "plex";

    for (const media of mediaByCollection.get(collection.id) || []) {
      const added = Date.parse(media?.addDate);

      if (!Number.isFinite(added)) continue;

      const leavesAt = added + Number(collection.deleteAfterDays) * DAY;

      if (leavesAt > now + windowDays * DAY) continue;

      const source = isMovie
        ? byTmdbMovie.get(Number(media.tmdbId))
        : byTvdb.get(Number(media.tvdbId)) || byTmdbShow.get(Number(media.tmdbId));

      if (!source) continue;

      const key = `${isMovie ? "movie" : "show"}:${source.id}`;
      const existing = items.get(key);

      if (existing && existing.leavesAt <= leavesAt) continue;

      items.set(key, {
        kind: isMovie ? "movie" : "show",
        // A whole show, or only part of it (a season or some episodes).
        scope: isMovie ? "movie" : collection.type === "show" ? "show" : "part",
        title: String(source.title || ""),
        year: source.year || null,
        genres: Array.isArray(source.genres) ? source.genres : [],
        tmdbId: source.tmdbId || null,
        tvdbId: source.tvdbId || null,
        poster: artworkUrl(source.images, "poster", 342),
        backdrop: artworkUrl(source.images, "fanart", 780),
        ratingKey: isPlex && media.mediaServerId ? String(media.mediaServerId) : null,
        leavesAt: Math.max(leavesAt, now)
      });
    }
  }

  return [...items.values()].sort((a, b) => a.leavesAt - b.leavesAt);
}
