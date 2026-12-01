import { createLogger } from "../logger.js";
import { KeelarrError } from "../errors.js";
import { appendActivity, loadSettings } from "../store.js";
import { inspectContainers } from "../runtimes/index.js";
import { buildEndpoint, inspectNetworkDrivers, resolveLink } from "../wiring/topology.js";
import { readApiKey } from "../wiring/api-keys.js";
import { getServiceDefinition } from "../service-catalog.js";
import { cadenceDays } from "../newsletter/config.js";
import { NEWSLETTER_TOLERANCE_MS, describeNextNewsletter } from "../newsletter/schedule.js";
import { libraryApi, maintainerrNewsletterApi, removingCollections, seerrApi } from "../newsletter/sources.js";
import { readNewsletterConfig, readNewsletterState } from "../newsletter/store.js";
import { normalizeCalendarConfig } from "../calendar/config.js";
import {
  dayKeyIn,
  foldLeaving,
  foldSeasonDrops,
  indexRequesters,
  isDayKey,
  keelarrScheduleEvents,
  normalizeLidarrCalendar,
  normalizeMaintainerrCalendar,
  normalizeRadarrCalendar,
  normalizeSonarrCalendar,
  rangeInstants,
  leavingItemEvent,
  requestersFor,
  sortEvents
} from "../calendar/events.js";
import { renderIcs } from "../calendar/ics.js";
import { calendarApi, maintainerrActionApi, searchApi } from "../calendar/sources.js";
import {
  feedTokenMatches,
  newFeedToken,
  readCalendarConfig,
  readCalendarSecrets,
  writeCalendarConfig,
  writeCalendarSecrets
} from "../calendar/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000;
// Past this, a cached answer is served while a fresh one is read behind it.
const STALE_MS = 6 * 60 * 60 * 1000;
// Maintainerr's queue and the libraries that name it change slowly and are the
// heaviest reads, so they are kept longer than the calendars.
const LEAVING_CACHE_MS = 30 * 60 * 1000;
// Where each app is and its key: inspecting containers and reading config
// files is most of a read's time, and changes only when the stack does.
// Kept in memory only, never written down.
const CONNECT_CACHE_MS = 10 * 60 * 1000;
const MAX_RANGE_DAYS = 120;

const SOURCE_NAMES = { sonarr: "Sonarr", radarr: "Radarr", lidarr: "Lidarr", maintainerr: "Maintainerr", seerr: "Seerr", keelarr: "Keelarr" };

function hostAddressFrom(settings) {
  try {
    return new URL(settings.hostUrl).hostname;
  } catch {
    return null;
  }
}

function addDays(day, days) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function positiveIds(value) {
  return [...new Set([].concat(value ?? []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 200);
}

/**
 * The master calendar.
 *
 * Reads each app's own calendar the way wiring and the newsletter do: the
 * address resolved from the controller's side of the network, the API key read
 * from the app's config when needed and never kept. Answers are cached for five
 * minutes, and each app succeeds or fails on its own.
 */
/**
 * The newsletter's sends up to a day, from the scheduler's own rules, so a
 * monthly cadence lands on the first chosen weekday rather than every 28 days.
 */
export function upcomingNewsletterSends({ now, newsletter, tz, state, end, limit = 120 }) {
  const sends = [];
  let at = now;
  let assumed = state || {};

  while (sends.length < limit) {
    const next = describeNextNewsletter({ now: at, config: newsletter, tz, state: assumed });
    if (!next) break;

    const sendAt = Date.parse(next);
    const day = dayKeyIn(tz, sendAt);
    if (day > end) break;

    sends.push(next);
    assumed = { ...assumed, lastWindowKey: day, lastRunAt: next };
    at = sendAt + NEWSLETTER_TOLERANCE_MS;
  }

  return sends;
}

export class CalendarService {
  constructor({
    logger = null,
    loadSettingsImpl = loadSettings,
    appendActivityImpl = appendActivity,
    inspectContainersImpl = inspectContainers,
    inspectNetworkDriversImpl = inspectNetworkDrivers,
    readApiKeyImpl = readApiKey,
    readConfigImpl = readCalendarConfig,
    writeConfigImpl = writeCalendarConfig,
    readSecretsImpl = readCalendarSecrets,
    writeSecretsImpl = writeCalendarSecrets,
    readNewsletterConfigImpl = readNewsletterConfig,
    readNewsletterStateImpl = readNewsletterState,
    calendarApiImpl = calendarApi,
    searchApiImpl = searchApi,
    libraryApiImpl = libraryApi,
    seerrApiImpl = seerrApi,
    maintainerrApiImpl = maintainerrNewsletterApi,
    maintainerrActionApiImpl = maintainerrActionApi,
    nowImpl = () => Date.now()
  } = {}) {
    this.logger = logger || createLogger({ bindings: { component: "calendar" } });
    this.loadSettings = loadSettingsImpl;
    this.appendActivity = appendActivityImpl;
    this.inspectContainers = inspectContainersImpl;
    this.inspectNetworkDrivers = inspectNetworkDriversImpl;
    this.readApiKey = readApiKeyImpl;
    this.readConfig = readConfigImpl;
    this.writeConfig = writeConfigImpl;
    this.readSecrets = readSecretsImpl;
    this.writeSecrets = writeSecretsImpl;
    this.readNewsletterConfig = readNewsletterConfigImpl;
    this.readNewsletterState = readNewsletterStateImpl;
    this.calendar = calendarApiImpl;
    this.search = searchApiImpl;
    this.library = libraryApiImpl;
    this.seerr = seerrApiImpl;
    this.maintainerr = maintainerrApiImpl;
    this.maintainerrActions = maintainerrActionApiImpl;
    this.now = nowImpl;
    this.cache = new Map();
    this.refreshing = new Map();
    this.leavingCache = null;
    this.leavingGeneration = 0;
    this.connectCache = new Map();
    this.cacheGeneration = 0;
    this.readSeq = 0;
    this.latestRead = new Map();
  }

  clearCache() {
    this.cache.clear();
    this.leavingCache = null;
    // A read already under way began before this; it must not refill the cache.
    this.leavingGeneration += 1;
    this.cacheGeneration += 1;
    // Reads under way began before this; later callers must not join them.
    this.refreshing.clear();
    this.connectCache.clear();
  }

  /* -------------------------------------------------------------- connect */

  /** Where each wanted app answers from the controller's side, and its key. */
  /** connect(), remembered briefly per set of apps and stack layout. */
  async connectCached(settings, ids, { force = false } = {}) {
    // Keyed on all of the settings: the runtime, namespace, host address and
    // anything else that decides where the apps are changes the answer.
    const key = JSON.stringify([ids, settings]);
    const cached = this.connectCache.get(key);
    if (!force && cached && this.now() - cached.at < CONNECT_CACHE_MS) return cached.promise;

    const promise = this.connect(settings, ids);
    this.connectCache.set(key, { at: this.now(), promise });
    promise.then((result) => {
      // A failed link is not remembered: the next read tries again.
      if (Object.keys(result.problems || {}).length && this.connectCache.get(key)?.promise === promise) this.connectCache.delete(key);
    }, () => {
      if (this.connectCache.get(key)?.promise === promise) this.connectCache.delete(key);
    });
    if (this.connectCache.size > 10) this.connectCache.delete(this.connectCache.keys().next().value);
    return promise;
  }

  async connect(settings, ids) {
    const wanted = ids.filter((id) => settings.selectedServiceIds.includes(id) && settings.services[id]);
    const services = wanted.map((id) => settings.services[id]);
    const apps = {};
    const problems = {};

    if (!services.length) {
      return { apps, problems };
    }

    const inspects = await this.inspectContainers(settings, [...services.map((service) => service.containerName), "keelarr"], { logger: this.logger });
    const byName = new Map((inspects || []).map((inspect) => [String(inspect?.Name || "").replace(/^\//, ""), inspect]));
    const drivers = await this.inspectNetworkDrivers(
      settings,
      (inspects || []).flatMap((inspect) => Object.keys(inspect?.NetworkSettings?.Networks || {})),
      { logger: this.logger }
    );
    const controller = buildEndpoint({ serviceId: "keelarr", name: "Keelarr", containerName: "keelarr", fallbackPort: null, inspect: byName.get("keelarr"), networkDrivers: drivers });
    const hostAddress = hostAddressFrom(settings);

    const pendingKeys = [];

    for (const service of services) {
      const endpoint = buildEndpoint({
        serviceId: service.id,
        name: service.name,
        containerName: service.containerName,
        fallbackPort: getServiceDefinition(service.id)?.defaultPort || service.port,
        inspect: byName.get(service.containerName),
        networkDrivers: drivers
      });

      if (!endpoint.running) {
        problems[service.id] = `${service.name} is not running.`;
        continue;
      }

      const link = resolveLink(controller, endpoint, { hostAddress });

      if (!link.ok) {
        problems[service.id] = `Keelarr cannot reach ${service.name}: ${link.reason}`;
        continue;
      }

      if (service.id === "maintainerr") {
        apps.maintainerr = { baseUrl: link.baseUrl, key: null, name: service.name };
        continue;
      }

      pendingKeys.push((async () => {
        const key = (await this.readApiKey(settings, service, { logger: this.logger })).key;

        if (!key) {
          problems[service.id] = `Keelarr could not read ${service.name}'s API key.`;
          return;
        }

        apps[service.id] = { baseUrl: link.baseUrl, key, name: service.name };
      })());
    }

    // Each app's key is in its own container; read them together.
    await Promise.all(pendingKeys);
    return { apps, problems };
  }

  /* --------------------------------------------------------------- events */

  normalizeRange(start, end, tz) {
    const today = dayKeyIn(tz, this.now());
    const from = isDayKey(start) ? start : addDays(today, -7);
    let to = isDayKey(end) ? end : addDays(from, 41);

    if (to < from) to = from;
    if ((Date.parse(to) - Date.parse(from)) / DAY_MS > MAX_RANGE_DAYS) to = addDays(from, MAX_RANGE_DAYS);

    return { start: from, end: to };
  }

  /**
   * Every event in a range of local days, each app read once. `sources` says
   * which apps answered, so the page can name the one that did not.
   */
  async gather(range, { config, settings, force = false } = {}) {
    const tz = settings.tz || "UTC";
    const cacheKey = JSON.stringify([range, config.sources, config.radarrReleases, config.showUnmonitored, config.foldSeasonDrops, tz]);
    const cached = this.cache.get(cacheKey);

    if (!force && cached) {
      const age = this.now() - cached.at;
      if (age < CACHE_MS) return cached.result;

      // Older: answer now with what we have and read again behind it, so the
      // page never waits on a slow app it has already seen.
      if (age < STALE_MS) {
        this.refreshInBackground(cacheKey, range, { config, settings });
        return { ...cached.result, stale: true };
      }
    }

    return this.readFresh(cacheKey, range, { config, settings, force });
  }

  /** One read per key at a time; a second caller waits on the first. */
  readFresh(cacheKey, range, { config, settings, force = false }) {
    const running = this.refreshing.get(cacheKey);
    // A Refresh asks the apps again even if a read is already under way.
    if (running && !force) return running;

    const promise = this.read(cacheKey, range, { config, settings, force }).finally(() => {
      if (this.refreshing.get(cacheKey) === promise) this.refreshing.delete(cacheKey);
    });
    this.refreshing.set(cacheKey, promise);
    return promise;
  }

  refreshInBackground(cacheKey, range, { config, settings }) {
    if (this.refreshing.has(cacheKey)) return;
    this.readFresh(cacheKey, range, { config, settings }).catch((error) => {
      this.logger.warn?.("calendar.refresh_failed", { error: error.message });
    });
  }

  async read(cacheKey, range, { config, settings, force = false }) {
    // Only the newest read of a range, begun since the last Keep or Refresh
    // cleared things, may fill the cache; a slower older one must not.
    const generation = this.cacheGeneration;
    const token = ++this.readSeq;
    this.latestRead.set(cacheKey, token);
    const tz = settings.tz || "UTC";
    const now = this.now();
    const { from, to } = rangeInstants(range);
    const want = ["sonarr", "radarr", "lidarr", "maintainerr"].filter((id) => config.sources[id]);
    // Maintainerr's records carry ids, not titles: Radarr and Sonarr name them.
    const connectIds = [...new Set([...want, "seerr", ...(config.sources.maintainerr ? ["radarr", "sonarr"] : [])])];
    const { apps, problems } = await this.connectCached(settings, connectIds, { force });
    const sources = [];
    const events = [];
    const unmonitored = config.showUnmonitored;

    const report = (id, ok, error = null, count = 0) => sources.push({ id, name: SOURCE_NAMES[id], ok, error, count });
    const absent = (id) => !settings.selectedServiceIds.includes(id);

    const tasks = [];

    if (config.sources.sonarr && !absent("sonarr")) {
      tasks.push((async () => {
        if (!apps.sonarr) return report("sonarr", false, problems.sonarr);
        const result = await this.calendar.sonarr(apps.sonarr.baseUrl, apps.sonarr.key, { from, to, unmonitored });
        if (!result.ok) return report("sonarr", false, `Sonarr: ${result.error}`);
        let list = normalizeSonarrCalendar(result.data, { now, tz, range });
        if (config.foldSeasonDrops) list = foldSeasonDrops(list);
        events.push(...list);
        report("sonarr", true, null, list.length);
      })());
    }

    if (config.sources.radarr && !absent("radarr")) {
      tasks.push((async () => {
        if (!apps.radarr) return report("radarr", false, problems.radarr);
        const result = await this.calendar.radarr(apps.radarr.baseUrl, apps.radarr.key, { from, to, unmonitored });
        if (!result.ok) return report("radarr", false, `Radarr: ${result.error}`);
        const list = normalizeRadarrCalendar(result.data, { now, tz, range, releases: config.radarrReleases });
        events.push(...list);
        report("radarr", true, null, list.length);
      })());
    }

    if (config.sources.lidarr && !absent("lidarr")) {
      tasks.push((async () => {
        if (!apps.lidarr) return report("lidarr", false, problems.lidarr);
        const result = await this.calendar.lidarr(apps.lidarr.baseUrl, apps.lidarr.key, { from, to, unmonitored });
        if (!result.ok) return report("lidarr", false, `Lidarr: ${result.error}`);
        const list = normalizeLidarrCalendar(result.data, { now, tz, range });
        events.push(...list);
        report("lidarr", true, null, list.length);
      })());
    }

    if (config.sources.maintainerr && !absent("maintainerr")) {
      tasks.push((async () => {
        if (!apps.maintainerr) return report("maintainerr", false, problems.maintainerr);
        const list = await this.gatherLeaving(apps, { now, tz, range, force });
        if (!list.ok) return report("maintainerr", false, list.error);
        const leaving = config.foldSeasonDrops ? foldLeaving(list.events) : list.events;
        events.push(...leaving);
        report("maintainerr", true, list.error, list.events.length);
      })());
    }

    let requesters = new Map();

    if (!absent("seerr")) {
      tasks.push((async () => {
        if (!apps.seerr) return report("seerr", false, problems.seerr || "Seerr is not reachable.");
        const result = await this.seerr.requests(apps.seerr.baseUrl, apps.seerr.key);
        if (!result.ok) return report("seerr", false, `Seerr: ${result.error}`);
        requesters = indexRequesters(result.data);
        report("seerr", true, null, requesters.size);
      })());
    }

    if (config.sources.keelarr) {
      tasks.push((async () => {
        try {
          const [newsletter, state] = await Promise.all([this.readNewsletterConfig(), this.readNewsletterState()]);
          const newsletterAts = upcomingNewsletterSends({ now, newsletter, tz, state, end: range.end });
          const list = keelarrScheduleEvents({ settings, newsletter, range, now, newsletterAts, cadenceDays: cadenceDays(newsletter.cadence) });
          events.push(...list);
          report("keelarr", true, null, list.length);
        } catch (error) {
          report("keelarr", false, `Keelarr's schedule: ${error.message}`);
        }
      })());
    }

    await Promise.all(tasks);

    for (const event of events) {
      event.requestedBy = requestersFor(event, requesters);
      for (const item of event.items || []) item.requestedBy = requestersFor(leavingItemEvent(item), requesters);
    }

    const result = { range, events: sortEvents(events), sources: sources.sort((a, b) => Object.keys(SOURCE_NAMES).indexOf(a.id) - Object.keys(SOURCE_NAMES).indexOf(b.id)), fetchedAt: new Date(now).toISOString() };
    if (generation === this.cacheGeneration && this.latestRead.get(cacheKey) === token) {
      this.cache.set(cacheKey, { at: now, result });
      this.latestRead.delete(cacheKey);
    }

    if (this.cache.size > 30) {
      this.cache.delete(this.cache.keys().next().value);
    }

    return result;
  }

  async gatherLeaving(apps, { now, tz, range, force = false }) {
    const raw = await this.readLeaving(apps, { force });
    if (!raw.ok) return { ok: false, error: raw.error, events: [] };

    return {
      ok: true,
      error: raw.notes.length ? raw.notes.join(" ") : null,
      events: normalizeMaintainerrCalendar({ collections: raw.removing, mediaByCollection: raw.mediaByCollection, movies: raw.movies, series: raw.series, now, tz, range })
    };
  }

  /**
   * Maintainerr's removal queue and the Radarr and Sonarr libraries that name
   * it, read together and kept for half an hour. It does not depend on the
   * range, so every month and the feed share one read.
   */
  async readLeaving(apps, { force = false } = {}) {
    const cached = this.leavingCache;
    if (!force && cached?.data && this.now() - cached.at < LEAVING_CACHE_MS) return cached.data;
    if (!force && cached?.promise) return cached.promise;

    const generation = this.leavingGeneration;
    const promise = this.fetchLeaving(apps).then((data) => {
      // Only the latest read, started since the last Keep, may fill the cache.
      if (generation === this.leavingGeneration && this.leavingCache?.promise === promise) {
        this.leavingCache = data.ok ? { at: this.now(), data } : null;
      }
      return data;
    }, (error) => {
      if (this.leavingCache?.promise === promise) this.leavingCache = null;
      throw error;
    });
    this.leavingCache = { ...(cached || {}), promise };
    return promise;
  }

  async fetchLeaving(apps) {
    const base = apps.maintainerr.baseUrl;
    const collections = await this.maintainerr.collections(base);

    if (!collections.ok) {
      return { ok: false, error: `Maintainerr: ${collections.error}` };
    }

    const removing = removingCollections(collections.data);
    const notes = [];
    // Every collection's titles and the libraries that name them, at once;
    // a library is asked only when a collection needs it, so an app that is
    // slow and unneeded cannot hold the page up.
    const needsMovies = removing.some((collection) => collection.type === "movie");
    const needsShows = removing.some((collection) => collection.type !== "movie");
    const [lists, movies, series] = await Promise.all([
      Promise.all(removing.map((collection) => this.maintainerr.media(base, collection.id))),
      needsMovies && apps.radarr ? this.library.movies(apps.radarr.baseUrl, apps.radarr.key) : { ok: true, data: [] },
      needsShows && apps.sonarr ? this.library.series(apps.sonarr.baseUrl, apps.sonarr.key) : { ok: true, data: [] }
    ]);
    const mediaByCollection = new Map();

    lists.forEach((media, index) => {
      const collection = removing[index];
      if (media.ok) mediaByCollection.set(collection.id, Array.isArray(media.data) ? media.data : Array.isArray(media.data?.items) ? media.data.items : []);
      else notes.push(`Maintainerr did not list "${collection.title}".`);
    });

    if (!movies.ok || !series.ok) notes.push("Some titles could not be named, because Radarr or Sonarr did not answer.");

    // Keep only what naming a title needs; a library can be thousands deep.
    const slim = (item) => ({ id: item.id, title: item.title, tmdbId: item.tmdbId, tvdbId: item.tvdbId, overview: item.overview, images: item.images });

    return {
      ok: true,
      removing,
      mediaByCollection,
      movies: (movies.data || []).map(slim),
      series: (series.data || []).map(slim),
      notes
    };
  }

  /**
   * The ranges the Calendar page opens on (this month's grid, this week and
   * the agenda, as the page works them out), so a visit is answered from
   * memory. Run at startup and every half hour; with answers served while
   * stale for six hours, the page never waits on the apps to open.
   */
  async warm() {
    const [settings, config] = await Promise.all([this.loadSettings(), this.readConfig()]);
    const tz = settings.tz || "UTC";
    const today = dayKeyIn(tz, this.now());
    const addDays = (day, days) => {
      const date = new Date(`${day}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };
    const startOfWeek = (day) => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() - config.weekStart + 7) % 7));
    const monthStart = startOfWeek(`${today.slice(0, 7)}-01`);
    const weekStart = startOfWeek(today);
    const ranges = [
      { start: monthStart, end: addDays(monthStart, 41) },
      { start: weekStart, end: addDays(weekStart, 6) },
      { start: today, end: addDays(today, 27) }
    ];

    for (const range of ranges) {
      // One after another: the first fills the shared Maintainerr and app
      // caches, so the rest are quick and the apps are not asked three times.
      await this.gather(this.normalizeRange(range.start, range.end, tz), { config, settings, force: false });
    }

    return ranges;
  }

  /** The calendar page: events for a range, the settings, and the feed's path. */
  async describe({ start, end, force = false } = {}) {
    const [settings, config, secrets] = await Promise.all([this.loadSettings(), this.readConfig(), this.readSecrets()]);
    const tz = settings.tz || "UTC";
    const range = this.normalizeRange(start, end, tz);
    const result = await this.gather(range, { config, settings, force: force === true || force === "1" });

    return {
      ok: true,
      tz,
      today: dayKeyIn(tz, this.now()),
      config,
      feed: { enabled: config.feedEnabled, path: config.feedEnabled ? `/calendar/feed/${secrets.feedToken}.ics` : null },
      ...result
    };
  }

  /* ------------------------------------------------------------- settings */

  async saveConfig(input = {}) {
    const current = await this.readConfig();
    const incoming = input.config && typeof input.config === "object" ? input.config : input;
    const config = await this.writeConfig(normalizeCalendarConfig({
      ...current,
      ...incoming,
      sources: { ...current.sources, ...(incoming.sources || {}) },
      radarrReleases: { ...current.radarrReleases, ...(incoming.radarrReleases || {}) }
    }));
    this.clearCache();

    if (config.feedEnabled !== current.feedEnabled) {
      await this.appendActivity({
        kind: "calendar",
        level: "info",
        message: config.feedEnabled ? "Calendar feed turned on." : "Calendar feed turned off. Its link no longer works."
      }).catch(() => {});
    }

    const secrets = await this.readSecrets();
    return { ok: true, config, feed: { enabled: config.feedEnabled, path: config.feedEnabled ? `/calendar/feed/${secrets.feedToken}.ics` : null } };
  }

  async rotateFeed() {
    const secrets = await this.readSecrets();
    const updated = await this.writeSecrets({ ...secrets, feedToken: newFeedToken() });
    const config = await this.readConfig();

    await this.appendActivity({ kind: "calendar", level: "info", message: "Calendar feed link replaced. The old link no longer works." }).catch(() => {});

    return { ok: true, feed: { enabled: config.feedEnabled, path: config.feedEnabled ? `/calendar/feed/${updated.feedToken}.ics` : null } };
  }

  /* ----------------------------------------------------------------- feed */

  /** The .ics body for a token, or null when the feed is off or the token is wrong. */
  async feed(token) {
    const [config, secrets] = await Promise.all([this.readConfig(), this.readSecrets()]);

    if (!config.feedEnabled || !feedTokenMatches(secrets.feedToken, String(token || ""))) {
      return null;
    }

    const settings = await this.loadSettings();
    const tz = settings.tz || "UTC";
    const today = dayKeyIn(tz, this.now());
    const range = { start: addDays(today, -config.feedPastDays), end: addDays(today, config.feedFutureDays) };
    const result = await this.gather(range, { config, settings });
    const events = result.events.filter((event) => event.kind !== "update");

    return renderIcs(events, { tz, now: this.now(), name: "Keelarr", host: "keelarr" });
  }

  /* -------------------------------------------------------------- actions */

  /**
   * Search now, or Keep. What to act on is named by the ids the event
   * carried; each is checked for shape here, and the app itself decides
   * whether it exists.
   */
  async runAction(input = {}) {
    const action = String(input.action || "");
    const settings = await this.loadSettings();

    if (action === "search") {
      const app = String(input.source || "");
      const ids = positiveIds(app === "sonarr" ? input.episodeIds : app === "radarr" ? input.movieIds : app === "lidarr" ? input.albumIds : []);

      if (!["sonarr", "radarr", "lidarr"].includes(app) || !ids.length) {
        throw new KeelarrError("Nothing to search for.", { statusCode: 400 });
      }

      const { apps, problems } = await this.connect(settings, [app]);

      if (!apps[app]) {
        throw new KeelarrError(problems[app] || `${SOURCE_NAMES[app]} is not in your stack.`, { statusCode: 409 });
      }

      const result = await this.search[app](apps[app].baseUrl, apps[app].key, ids);

      if (!result.ok) {
        throw new KeelarrError(`${SOURCE_NAMES[app]}: ${result.error}`, { statusCode: 502 });
      }

      const label = String(input.label || "").slice(0, 160);
      await this.appendActivity({ kind: "calendar", level: "info", message: `Asked ${SOURCE_NAMES[app]} to search${label ? ` for ${label}` : ""}.` }).catch(() => {});
      this.clearCache();

      return { ok: true, message: `${SOURCE_NAMES[app]} is searching. It shows in ${SOURCE_NAMES[app]}'s tasks.` };
    }

    if (action === "keep") {
      const collectionId = Number(input.collectionId);
      const mediaServerId = String(input.mediaServerId || "");

      if (!Number.isInteger(collectionId) || collectionId <= 0 || !/^[A-Za-z0-9_-]{1,64}$/.test(mediaServerId)) {
        throw new KeelarrError("That title cannot be kept from here.", { statusCode: 400 });
      }

      const { apps, problems } = await this.connect(settings, ["maintainerr"]);

      if (!apps.maintainerr) {
        throw new KeelarrError(problems.maintainerr || "Maintainerr is not in your stack.", { statusCode: 409 });
      }

      const result = await this.maintainerrActions.keep(apps.maintainerr.baseUrl, { collectionId, mediaServerId });

      if (!result.ok) {
        throw new KeelarrError(`Maintainerr: ${result.status === 409 ? "a rule run is in progress. Try again in a minute." : result.error}`, { statusCode: 502 });
      }

      // Maintainerr answers 201 with its own verdict inside.
      if (result.data && typeof result.data === "object" && Number(result.data.code) === 0) {
        throw new KeelarrError(`Maintainerr: ${String(result.data.message || "it did not keep the title.").slice(0, 200)}`, { statusCode: 502 });
      }

      const label = String(input.label || "").slice(0, 160);
      await this.appendActivity({ kind: "calendar", level: "info", message: `Kept ${label || "a title"} out of a Maintainerr removal collection.` }).catch(() => {});
      this.clearCache();

      return { ok: true, message: `Kept${label ? ` ${label}` : ""}. Maintainerr won't remove it with this collection.` };
    }

    throw new KeelarrError("Unknown calendar action.", { statusCode: 400 });
  }
}
