import { localClockIn } from "../clock.js";
import { displayServerName } from "./config.js";
import { titleKey } from "./sources.js";

/**
 * Builds one viewer's email as data: what goes in each section and why, with
 * no HTML. Pure, so every choice it makes — what leads, what is left out, what
 * the subject says — is testable without a mail server or a media server.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// A play counts as started past 5% and finished past 90%, which is where Plex
// itself marks something watched.
const STARTED = 5;
const FINISHED = 90;
// Something abandoned two months ago is not "continue watching", it is a
// decision.
const IN_PROGRESS_WINDOW_MS = 60 * DAY_MS;

export function firstName(name) {
  const first = String(name || "").trim().split(/\s+/)[0];
  return first || "there";
}

export function plexUrl(serverId, ratingKey) {
  if (!serverId || !ratingKey) {
    return null;
  }

  return `https://app.plex.tv/desktop/#!/server/${encodeURIComponent(serverId)}/details?key=${encodeURIComponent(`/library/metadata/${ratingKey}`)}`;
}

function seerrUrl(base, kind, tmdbId) {
  return base && tmdbId ? `${base}/${kind === "movie" ? "movie" : "tv"}/${tmdbId}` : null;
}

/** "S2 E1–E4", "S2 E3", or "6 new episodes" across seasons. */
export function describeEpisodes(episodes) {
  if (!episodes.length) {
    return "";
  }

  const seasons = new Set(episodes.map((item) => item.season));

  if (seasons.size > 1) {
    return `${episodes.length} new episodes`;
  }

  const first = episodes[0];
  const last = episodes[episodes.length - 1];
  const contiguous = last.episode - first.episode === episodes.length - 1;

  if (episodes.length === 1) {
    return `S${first.season} E${first.episode}`;
  }

  return contiguous ? `S${first.season} E${first.episode}–E${last.episode}` : `S${first.season} · ${episodes.length} new episodes`;
}

function requested(item, requests) {
  if (!requests) {
    return false;
  }

  if (item.kind === "movie") {
    return requests.has(`movie:${item.tmdbId}`);
  }

  return (item.tvdbId && requests.has(`tv:tvdb:${item.tvdbId}`)) || (item.tmdbId && requests.has(`tv:tmdb:${item.tmdbId}`));
}

/** Shows this viewer has watched recently, most-watched first. */
function watchedShows(history, now) {
  const counts = new Map();

  for (const row of history) {
    if (row.kind === "episode" && row.show && now - row.at <= 90 * DAY_MS) {
      const key = titleKey(row.show);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }

  return counts;
}

function linkFor(item, { serverId, plexIndex, seerrPublicUrl }) {
  const plexKey = item.kind === "movie"
    ? plexIndex.movies.get(titleKey(item.title, item.year)) || plexIndex.movies.get(titleKey(item.title))
    : plexIndex.shows.get(titleKey(item.title));

  return plexUrl(serverId, plexKey) || seerrUrl(seerrPublicUrl, item.kind, item.tmdbId);
}

/**
 * Indexes Tautulli's recently-added list by title, which is the only thing a
 * Radarr import and a Plex library item reliably share.
 */
export function buildPlexIndex(recentlyAdded) {
  const movies = new Map();
  const shows = new Map();

  for (const item of recentlyAdded || []) {
    if (item.kind === "movie" && item.ratingKey) {
      movies.set(titleKey(item.title, item.year), item.ratingKey);
      movies.set(titleKey(item.title), movies.get(titleKey(item.title)) || item.ratingKey);
    } else if (item.show && item.showKey) {
      shows.set(titleKey(item.show), shows.get(titleKey(item.show)) || item.showKey);
    }
  }

  return { movies, shows };
}

/**
 * What this viewer started and did not finish, and the shows where the next
 * episode is waiting. The next-episode lookups need Sonarr, so this only names
 * the candidates; the caller resolves them and passes them to composeNewsletter.
 */
export function findContinueWatching(history, now) {
  const recent = history.filter((row) => now - row.at <= IN_PROGRESS_WINDOW_MS);
  const byItem = new Map();

  for (const row of recent) {
    const entry = byItem.get(row.ratingKey) || { row, percent: 0, finished: false, lastAt: 0 };
    entry.percent = Math.max(entry.percent, row.percent);
    entry.finished = entry.finished || row.watched || row.percent >= FINISHED;

    if (row.at >= entry.lastAt) {
      entry.lastAt = row.at;
      entry.row = row;
    }

    byItem.set(row.ratingKey, entry);
  }

  const latestByShow = new Map();

  for (const row of recent) {
    if (row.kind === "episode" && row.show && !(latestByShow.get(row.show)?.at >= row.at)) {
      latestByShow.set(row.show, row);
    }
  }

  // An episode left half-watched and then skipped past is not unfinished
  // business, so only the latest thing touched in each show counts.
  const inProgress = [...byItem.values()]
    .filter((entry) => !entry.finished && entry.percent >= STARTED)
    .filter((entry) => entry.row.kind === "movie" || latestByShow.get(entry.row.show)?.ratingKey === entry.row.ratingKey)
    .sort((a, b) => b.lastAt - a.lastAt)
    .map((entry) => ({ ...entry.row, percent: Math.round(entry.percent) }));

  const upNextCandidates = [...latestByShow.values()]
    .filter((row) => byItem.get(row.ratingKey)?.finished && row.season != null && row.episode != null)
    .sort((a, b) => b.at - a.at)
    .map((row) => ({ show: row.show, showKey: row.showKey, season: row.season, episode: row.episode, at: row.at }));

  return { inProgress, upNextCandidates };
}

function hours(seconds) {
  return Math.round(seconds / 360) / 10;
}

function formatHours(value) {
  return value >= 100 ? Math.round(value).toLocaleString("en-US") : String(value);
}

/** Thirteen weekly totals, oldest first, ending now. */
export function weeklyHours(history, now) {
  const weeks = Array.from({ length: 13 }, () => 0);

  for (const row of history) {
    const index = 12 - Math.floor((now - row.at) / (7 * DAY_MS));

    if (index >= 0 && index < 13) {
      weeks[index] += row.seconds;
    }
  }

  return weeks.map(hours);
}

function buildStats({ stats, history, now, tz }) {
  if (!stats || (stats.allTime.plays === 0 && stats.last90.plays === 0)) {
    return null;
  }

  const recent = history.filter((row) => now - row.at <= 90 * DAY_MS);
  const previous = stats.last180.seconds - stats.last90.seconds;
  const changePct = previous > 0 ? Math.round(((stats.last90.seconds - previous) / previous) * 100) : null;
  const facts = [];

  const showCounts = new Map();
  for (const row of recent) {
    if (row.kind === "episode" && row.show) {
      showCounts.set(row.show, (showCounts.get(row.show) || 0) + 1);
    }
  }
  const topShow = [...showCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (topShow) {
    facts.push({ value: topShow[0], label: `Most watched, ${topShow[1]} episode${topShow[1] === 1 ? "" : "s"}` });
  }

  const movies = new Set(recent.filter((row) => row.kind === "movie" && (row.watched || row.percent >= FINISHED)).map((row) => row.ratingKey));
  if (movies.size > 0) {
    facts.push({ value: `${movies.size} movie${movies.size === 1 ? "" : "s"}`, label: "Finished in 90 days" });
  }

  const byDay = new Map();
  for (const row of recent) {
    const local = localClockIn(tz, row.at);
    const day = new Date(`${local.dayKey}T00:00:00Z`).getUTCDay();
    const part = local.hour >= 17 || local.hour < 4 ? "nights" : local.hour >= 12 ? "afternoons" : "mornings";
    const key = `${WEEKDAYS[day]} ${part}`;
    byDay.set(key, (byDay.get(key) || 0) + row.seconds);
  }
  const topDay = [...byDay.entries()].sort((a, b) => b[1] - a[1])[0];
  if (topDay && topDay[1] > 0) {
    facts.push({ value: topDay[0], label: "When you watch most" });
  }

  const allHours = hours(stats.allTime.seconds);

  return {
    last90: { hours: formatHours(hours(stats.last90.seconds)), plays: stats.last90.plays, changePct },
    allTime: {
      hours: formatHours(allHours),
      plays: stats.allTime.plays,
      days: Math.round((allHours / 24) * 10) / 10
    },
    weeks: weeklyHours(history, now),
    facts: facts.slice(0, 3)
  };
}

function movieCaption(movie) {
  return [movie.genres[0], movie.year].filter(Boolean).join(" · ");
}

function showBadge(show, isRequested) {
  if (isRequested) {
    return "You asked";
  }

  if (show.isNewSeries) {
    return "New series";
  }

  return show.episodes.length > 1 ? `${show.episodes.length} new` : "New episode";
}

/** "Leaves today", "Leaves tomorrow", "Leaves in 5 days". */
export function describeLeaving(leavesAt, now) {
  const days = Math.max(0, Math.ceil((leavesAt - now) / DAY_MS));
  return days === 0 ? "Leaves today" : days === 1 ? "Leaves tomorrow" : `Leaves in ${days} days`;
}

/**
 * What is leaving, ranked for this viewer: things they started, then things
 * they asked for, then the rest by date. Movies they have finished are left
 * out, so nobody is nagged about what they have already seen.
 */
function buildLeavingSoon({ leaving, history, movieHistory, requests, watched, now, limit, links }) {
  if (!leaving.length) {
    return null;
  }

  // Their whole movie history when it was fetched, so a movie finished a year
  // ago still counts as finished.
  const movieRows = (movieHistory || history).filter((row) => row.kind === "movie");

  // The same movie: by Plex id when both sides have one, else by title and
  // year when both have a year, and by title alone only as a last resort, so
  // finishing Dune (1984) does not hide Dune (2021).
  const sameMovie = (row, item) => {
    if (row.ratingKey && item.ratingKey) return String(row.ratingKey) === String(item.ratingKey);
    if (row.year && item.year) return titleKey(row.title, row.year) === titleKey(item.title, item.year);
    return titleKey(row.title) === titleKey(item.title);
  };
  const isFinished = (row) => row.watched || row.percent >= FINISHED;
  const has = (state, item) => movieRows.some((row) => sameMovie(row, item) && (state === "finished" ? isFinished(row) : !isFinished(row) && row.percent >= STARTED));
  const finished = "finished";
  const started = "started";

  const ranked = leaving
    .filter((item) => item.kind !== "movie" || !has(finished, item))
    .map((item) => {
      const isRequested = requested(item, requests);
      const reason = item.kind === "movie"
        ? (has(started, item) ? "You started this" : isRequested ? "You asked for this" : null)
        : ((watched.get(titleKey(item.title)) || 0) > 0 ? "You've been watching" : isRequested ? "You asked for this" : null);
      const rank = reason === "You started this" || reason === "You've been watching" ? 2 : reason ? 1 : 0;
      return { ...item, reason, rank };
    })
    .sort((a, b) => b.rank - a.rank || a.leavesAt - b.leavesAt);

  const items = ranked.slice(0, Math.min(limit, 8)).map((item) => ({
    title: item.title,
    caption: item.scope === "part" ? `Some episodes · ${describeLeaving(item.leavesAt, now)}` : describeLeaving(item.leavesAt, now),
    image: item.poster,
    badge: item.reason,
    url: plexUrl(links.serverId, item.ratingKey) || linkFor(item, links)
  }));

  if (!items.length) {
    return null;
  }

  return {
    items,
    more: Math.max(0, ranked.length - items.length),
    // Only a title that matters to them makes the email worth sending on its
    // own; a stranger's movie leaving does not.
    relevant: ranked.filter((item) => item.rank > 0).length
  };
}

/**
 * This week's episodes of shows they watch and releases they asked for, from
 * the same calendar the Keelarr Calendar page reads. Only what is theirs: a
 * show they have not watched, or a movie someone else wanted, is left out.
 */
export function buildComingUp({ upcoming = [], history = [], requests, watched, now, tz, limit }) {
  if (!upcoming.length) {
    return null;
  }

  const seen = new Set();
  const items = [];

  for (const event of [...upcoming].sort((a, b) => String(a.start).localeCompare(String(b.start)))) {
    const isMovie = event.kind === "movie";
    const item = { kind: isMovie ? "movie" : "show", tmdbId: event.ids?.tmdbId, tvdbId: event.ids?.tvdbId };
    const isRequested = requested(item, requests);
    const isWatched = !isMovie && (watched.get(titleKey(event.title)) || 0) > 0;

    if (!isRequested && !isWatched) continue;

    const key = `${item.kind}:${titleKey(event.title)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const day = event.allDay ? new Date(`${event.day}T12:00:00Z`) : new Date(event.start);
    const when = day.toLocaleDateString("en-US", { timeZone: event.allDay ? "UTC" : tz || "UTC", weekday: "short", month: "short", day: "numeric" });
    const detail = isMovie
      ? event.subtitle.split(" · ")[0]
      : event.folded ? `${event.folded} episodes` : event.subtitle.split(" · ")[0];

    items.push({
      title: event.title,
      caption: `${when} · ${detail}`,
      image: event.poster,
      badge: isRequested ? "You asked" : event.note || null,
      url: null
    });
  }

  if (!items.length) {
    return null;
  }

  return { items: items.slice(0, Math.min(limit, 8)), more: Math.max(0, items.length - Math.min(limit, 8)) };
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function joinList(parts) {
  if (parts.length <= 1) {
    return parts[0] || "";
  }

  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * One viewer's email.
 *
 * `movies` and `shows` are everything imported since the oldest watermark in
 * this run; each viewer sees only what arrived after their own `since`.
 */
export function composeNewsletter({
  viewer,
  since,
  // Each arrivals list can lag behind `since` when its source failed on an
  // earlier send, so those titles are not lost.
  moviesSince = since,
  showsSince = since,
  now,
  tz,
  config,
  movies = [],
  shows = [],
  requests = null,
  history = [],
  movieHistory = null,
  stats = null,
  upNext = [],
  leaving = [],
  upcoming = [],
  artIndex = new Map(),
  plexIndex = { movies: new Map(), shows: new Map() },
  serverId = null
}) {
  const server = displayServerName(config);
  const name = firstName(viewer.name);
  const links = { serverId, plexIndex, seerrPublicUrl: config.seerrPublicUrl };
  const watched = watchedShows(history, now);
  const sections = config.sections;
  const limit = config.maxItems;

  const myMovies = sections.newMovies || sections.hero
    ? movies.filter((movie) => movie.importedAt > moviesSince).map((movie) => ({ ...movie, requested: requested(movie, requests) }))
    : [];
  const myShows = sections.newTv || sections.hero
    ? shows
        .map((show) => ({ ...show, episodes: show.episodes.filter((item) => item.importedAt > showsSince) }))
        .filter((show) => show.episodes.length > 0)
        .map((show) => ({ ...show, requested: requested(show, requests), watchedCount: watched.get(titleKey(show.title)) || 0 }))
    : [];

  myMovies.sort((a, b) => Number(b.requested) - Number(a.requested) || b.importedAt - a.importedAt);
  myShows.sort((a, b) =>
    b.watchedCount - a.watchedCount
    || Number(b.requested) - Number(a.requested)
    || Number(b.isNewSeries) - Number(a.isNewSeries)
    || b.importedAt - a.importedAt);

  // The top pick: a request that arrived, then new episodes of a show they are
  // watching, then the newest movie. Taken out of its row so it is not shown
  // twice.
  let hero = null;

  if (sections.hero) {
    const candidates = [
      ...myMovies.filter((item) => item.requested),
      ...myShows.filter((item) => item.requested)
    ].sort((a, b) => b.importedAt - a.importedAt);
    const pick = candidates[0]
      || myShows.find((item) => item.watchedCount > 0)
      || myMovies.find((item) => item.backdrop)
      || myMovies[0]
      || myShows[0]
      || null;

    if (pick) {
      const isMovie = pick.kind === "movie";
      hero = {
        kind: pick.kind,
        title: pick.title,
        tag: pick.requested ? "You asked for this" : isMovie ? "New movie" : pick.watchedCount > 0 ? "New episodes" : pick.isNewSeries ? "New series" : "New episodes",
        blurb: pick.overview.length > 220 ? `${pick.overview.slice(0, 217).replace(/\s+\S*$/, "")}…` : pick.overview,
        detail: isMovie ? movieCaption(pick) : describeEpisodes(pick.episodes),
        image: pick.backdrop || pick.poster,
        url: linkFor(pick, links),
        requested: pick.requested
      };

      if (isMovie) {
        myMovies.splice(myMovies.indexOf(pick), 1);
      } else {
        myShows.splice(myShows.indexOf(pick), 1);
      }
    }
  }

  const newMovies = sections.newMovies && myMovies.length
    ? {
        items: myMovies.slice(0, limit).map((movie) => ({
          title: movie.title,
          caption: movieCaption(movie),
          image: movie.poster,
          badge: movie.requested ? "You asked" : null,
          url: linkFor(movie, links)
        })),
        more: Math.max(0, myMovies.length - limit)
      }
    : null;

  const newTv = sections.newTv && myShows.length
    ? {
        items: myShows.slice(0, limit).map((show) => ({
          title: show.title,
          caption: describeEpisodes(show.episodes),
          image: show.poster,
          badge: showBadge(show, show.requested),
          url: linkFor(show, links)
        })),
        more: Math.max(0, myShows.length - limit)
      }
    : null;

  let continueWatching = null;

  if (sections.continueWatching) {
    const { inProgress } = findContinueWatching(history, now);
    const items = [
      ...inProgress.map((row) => {
        const art = row.kind === "movie"
          ? artIndex.get(`movie:${titleKey(row.title, row.year)}`) || artIndex.get(`movie:${titleKey(row.title)}`)
          : artIndex.get(`show:${titleKey(row.show)}`);
        return {
          title: row.kind === "movie" ? row.title : row.show,
          caption: row.kind === "movie" ? `Movie · ${row.percent}% watched` : `S${row.season} E${row.episode} · ${row.percent}% watched`,
          image: art?.backdrop || art?.poster || null,
          progress: row.percent,
          url: plexUrl(serverId, row.ratingKey)
        };
      }),
      ...upNext.map((next) => {
        const art = artIndex.get(`show:${titleKey(next.show)}`);
        return {
          title: next.show,
          caption: `Up next · S${next.season} E${next.episode}`,
          image: art?.backdrop || art?.poster || null,
          progress: 0,
          url: plexUrl(serverId, next.showKey)
        };
      })
    ].slice(0, Math.min(limit, 6));

    continueWatching = items.length ? { items } : null;
  }

  const comingUp = sections.comingUp ? buildComingUp({ upcoming, history, requests, watched, now, tz, limit }) : null;

  const leavingSoon = sections.leavingSoon ? buildLeavingSoon({ leaving, history, movieHistory, requests, watched, now, limit, links }) : null;

  const statsSection = sections.stats ? buildStats({ stats, history, now, tz }) : null;

  const newCount = (hero ? 1 : 0) + myMovies.length + myShows.length;
  const isEmpty = newCount === 0 && !continueWatching && !(leavingSoon?.relevant > 0);

  // The subject leads with the most personal thing in the email.
  const others = newCount - (hero ? 1 : 0);
  let subject;

  if (hero?.requested) {
    subject = `${name}, ${hero.title} is ready${others > 0 ? `, plus ${plural(others, "new arrival")}` : ""}`;
  } else if (hero && hero.kind === "show" && hero.tag === "New episodes") {
    subject = `${name}, new episodes of ${hero.title} are here`;
  } else if (newCount > 0) {
    subject = `${name}, ${plural(newCount, "new title")} on ${server}`;
  } else if (leavingSoon?.relevant > 0 && leavingSoon.items[0]?.badge) {
    subject = `${name}, ${leavingSoon.items[0].title} is leaving ${server} soon`;
  } else {
    subject = `${name}, pick up where you left off`;
  }

  const summaryParts = [];
  const movieTotal = myMovies.length + (hero?.kind === "movie" ? 1 : 0);
  const showTotal = myShows.length + (hero?.kind === "show" ? 1 : 0);
  if (movieTotal) summaryParts.push(plural(movieTotal, "new movie"));
  if (showTotal) summaryParts.push(plural(showTotal, "show", "shows") + " with new episodes");
  if (continueWatching) summaryParts.push(`${plural(continueWatching.items.length, "thing")} you're partway through`);
  if (leavingSoon?.relevant > 0) summaryParts.push(`${plural(leavingSoon.relevant, "title")} of yours leaving soon`);
  const summary = summaryParts.length ? `${joinList(summaryParts)}.` : "";

  const sinceDays = Math.max(1, Math.round((now - since) / DAY_MS));

  return {
    subject,
    preheader: summary.charAt(0).toUpperCase() + summary.slice(1),
    server,
    accent: config.accentColor,
    greeting: {
      title: `Hi ${name}, here's your ${sinceDays <= 8 ? "week" : sinceDays <= 16 ? "two weeks" : "month"}.`,
      line: summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : "Here's what's new."
    },
    period: { from: new Date(since).toISOString(), to: new Date(now).toISOString() },
    note: config.adminNote || null,
    hero,
    newMovies,
    newTv,
    continueWatching,
    comingUp,
    leavingSoon,
    stats: statsSection,
    requestUrl: config.seerrPublicUrl || null,
    isEmpty
  };
}

/** Where a viewer's "since" starts: their last email, or one cadence back. */
export function viewerSince({ lastSentAt, cadence, now }) {
  const fallbackDays = cadence === "monthly" ? 31 : cadence === "biweekly" ? 14 : 7;
  const last = Date.parse(lastSentAt || "");
  const floor = now - 35 * DAY_MS;

  return Math.max(floor, Number.isFinite(last) ? last : now - fallbackDays * DAY_MS);
}
