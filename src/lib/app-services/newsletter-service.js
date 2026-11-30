import { createLogger } from "../logger.js";
import { KeelarrError } from "../errors.js";
import { JobRegistry, buildJobSnapshot } from "../jobs.js";
import { appendActivity, loadSettings } from "../store.js";
import { inspectContainers, readContainerFile } from "../runtimes/index.js";
import { buildEndpoint, inspectNetworkDrivers, resolveLink } from "../wiring/topology.js";
import { readApiKey } from "../wiring/api-keys.js";
import { getServiceDefinition } from "../service-catalog.js";
import {
  cadenceDays,
  configForViewer,
  findConfigProblems,
  normalizeNewsletterConfig,
  normalizeViewerPrefs,
  SECTION_IDS,
  SECTION_LABELS,
  viewerCadenceOptions
} from "../newsletter/config.js";
import { decideNewsletterRun, describeNextNewsletter, NEWSLETTER_TOLERANCE_MS } from "../newsletter/schedule.js";
import {
  buildArtIndex,
  findNextEpisode,
  libraryApi,
  maintainerrNewsletterApi,
  normalizeEpisodeImports,
  normalizeLeavingSoon,
  normalizeHistory,
  normalizeMovieImports,
  normalizeRecentlyAdded,
  normalizeTautulliUsers,
  normalizeWatchStats,
  parseTautulliConfig,
  removingCollections,
  requestsByPlexUser,
  seerrApi,
  tautulliApi,
  titleKey
} from "../newsletter/sources.js";
import { buildPlexIndex, composeNewsletter, findContinueWatching, viewerSince } from "../newsletter/compose.js";
import { renderNewsletterHtml, renderNewsletterText } from "../newsletter/render.js";
import { createMailer, describeSmtpError } from "../newsletter/mailer.js";
import { calendarApi } from "../calendar/sources.js";
import { dayKeyIn, normalizeRadarrCalendar, normalizeSonarrCalendar, foldSeasonDrops } from "../calendar/events.js";
import { preferencesPath, preferencesUrl, unsubscribeUrl, verifyViewerToken } from "../newsletter/tokens.js";
import {
  readNewsletterConfig,
  readNewsletterSecrets,
  readNewsletterState,
  writeNewsletterConfig,
  writeNewsletterSecrets,
  writeNewsletterState
} from "../newsletter/store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function hostAddressFrom(settings) {
  try {
    return new URL(settings.hostUrl).hostname;
  } catch {
    return null;
  }
}

/** The operator's one-line view of what a viewer chose, or null. */
function describeChoices(prefs, config) {
  const own = normalizeViewerPrefs(prefs, config);
  const parts = [];

  if (own.cadence) parts.push(own.cadence === "monthly" ? "Once a month" : "Every two weeks");

  const off = SECTION_IDS.filter((id) => config.sections[id] && own.sections[id] === false).map((id) => SECTION_LABELS[id]);
  if (off.length) parts.push(`No ${off.join(", ")}`);

  return parts.length ? parts.join(" · ") : null;
}

function isoDate(epoch) {
  return new Date(epoch).toISOString().slice(0, 10);
}

/**
 * The per-viewer newsletter.
 *
 * Reads Tautulli, Seerr, Radarr and Sonarr the way wiring does — address
 * resolved from the controller's side of the network, API key read from each
 * app's own config at the moment it is needed and never kept — and sends
 * through the operator's SMTP server. Plex itself is never called: Tautulli
 * already knows everything the email needs about it.
 */
export class NewsletterService {
  constructor({
    logger = null,
    jobs = null,
    loadSettingsImpl = loadSettings,
    appendActivityImpl = appendActivity,
    inspectContainersImpl = inspectContainers,
    inspectNetworkDriversImpl = inspectNetworkDrivers,
    readContainerFileImpl = readContainerFile,
    readApiKeyImpl = readApiKey,
    readConfigImpl = readNewsletterConfig,
    writeConfigImpl = writeNewsletterConfig,
    readStateImpl = readNewsletterState,
    writeStateImpl = writeNewsletterState,
    readSecretsImpl = readNewsletterSecrets,
    writeSecretsImpl = writeNewsletterSecrets,
    tautulliApiImpl = tautulliApi,
    seerrApiImpl = seerrApi,
    libraryApiImpl = libraryApi,
    maintainerrApiImpl = maintainerrNewsletterApi,
    calendarApiImpl = calendarApi,
    createMailerImpl = createMailer,
    nowImpl = () => Date.now(),
    env = process.env
  } = {}) {
    this.logger = logger || createLogger({ bindings: { component: "newsletter" } });
    this.jobs = jobs || new JobRegistry({ logger: this.logger });
    this.loadSettings = loadSettingsImpl;
    this.appendActivity = appendActivityImpl;
    this.inspectContainers = inspectContainersImpl;
    this.inspectNetworkDrivers = inspectNetworkDriversImpl;
    this.readContainerFile = readContainerFileImpl;
    this.readApiKey = readApiKeyImpl;
    this.readConfig = readConfigImpl;
    this.writeConfig = writeConfigImpl;
    this.readState = readStateImpl;
    this.writeState = writeStateImpl;
    this.readSecrets = readSecretsImpl;
    this.writeSecrets = writeSecretsImpl;
    this.tautulli = tautulliApiImpl;
    this.seerr = seerrApiImpl;
    this.library = libraryApiImpl;
    this.maintainerr = maintainerrApiImpl;
    this.calendar = calendarApiImpl;
    this.createMailer = createMailerImpl;
    this.now = nowImpl;
    this.env = env;
    this.stateQueue = Promise.resolve();
    this.tickInProgress = false;
  }

  /** The SMTP password: an environment variable wins over the stored one. */
  async smtpPassword() {
    if (this.env.KEELARR_SMTP_PASSWORD) {
      return { password: this.env.KEELARR_SMTP_PASSWORD, source: "environment" };
    }

    const secrets = await this.readSecrets();
    return secrets.smtpPassword ? { password: secrets.smtpPassword, source: "stored" } : { password: null, source: null };
  }

  updateState(change) {
    const next = this.stateQueue.then(async () => {
      const current = await this.readState();
      const updated = change(current);
      await this.writeState(updated);
      return updated;
    });
    this.stateQueue = next.catch(() => {});
    return next;
  }

  /* ------------------------------------------------------------- settings */

  async describe() {
    const [config, state, settings, password] = await Promise.all([
      this.readConfig(),
      this.readState(),
      this.loadSettings(),
      this.smtpPassword()
    ]);
    // Jobs live in memory and are pruned, so after a restart or a busy spell
    // the saved id names nothing. That is "no recent job", not an error.
    const lastJob = state.lastJobId && this.jobs.jobs?.has(state.lastJobId) ? this.jobs.get(state.lastJobId) : null;

    return {
      ok: true,
      config,
      password: { set: Boolean(password.password), source: password.source },
      problems: findConfigProblems(config, { hasPassword: Boolean(password.password) }),
      tz: settings.tz,
      nextRunAt: describeNextNewsletter({ now: this.now(), config, tz: settings.tz, state }),
      lastRunAt: state.lastRunAt,
      lastJob: lastJob ? buildJobSnapshot(lastJob) : null,
      tautulliSelected: settings.selectedServiceIds.includes("tautulli")
    };
  }

  async saveConfig(input = {}) {
    const current = await this.readConfig();
    const config = await this.writeConfig(normalizeNewsletterConfig({ ...current, ...(input.config || {}) }));

    if (typeof input.smtpPassword === "string" && input.smtpPassword.length > 0) {
      const secrets = await this.readSecrets();
      await this.writeSecrets({ ...secrets, smtpPassword: input.smtpPassword });
    } else if (input.clearSmtpPassword === true) {
      const secrets = await this.readSecrets();
      const { smtpPassword: _removed, ...rest } = secrets;
      await this.writeSecrets(rest);
    }

    await this.appendActivity({
      kind: "newsletter",
      level: "info",
      message: config.enabled ? "Newsletter settings saved. Sending is on." : "Newsletter settings saved. Sending is off."
    }).catch(() => {});

    return this.describe();
  }

  async verifySmtp() {
    const config = await this.readConfig();
    const { password } = await this.smtpPassword();
    const problems = findConfigProblems(config, { hasPassword: Boolean(password) });

    if (problems.length) {
      return { ok: false, error: problems.join(" ") };
    }

    const mailer = this.createMailer(config, password);

    try {
      await mailer.verify();
      return { ok: true, message: `Connected to ${config.smtpHost} and signed in.` };
    } catch (error) {
      this.logger.warn("newsletter.smtp_verify_failed", { code: error?.code || null });
      return { ok: false, error: describeSmtpError(error) };
    } finally {
      mailer.close();
    }
  }

  /* -------------------------------------------------------------- sources */

  /**
   * Where each app answers from the controller's side, and its key. Tautulli is
   * the one the newsletter cannot do without; the others each feed a section.
   */
  async connect(settings) {
    const ids = ["tautulli", "seerr", "radarr", "sonarr", "maintainerr"].filter((id) => settings.selectedServiceIds.includes(id) && settings.services[id]);
    const services = ids.map((id) => settings.services[id]);
    const inspects = await this.inspectContainers(settings, [...services.map((service) => service.containerName), "keelarr"], { logger: this.logger });
    const byName = new Map((inspects || []).map((inspect) => [String(inspect?.Name || "").replace(/^\//, ""), inspect]));
    const drivers = await this.inspectNetworkDrivers(
      settings,
      (inspects || []).flatMap((inspect) => Object.keys(inspect?.NetworkSettings?.Networks || {})),
      { logger: this.logger }
    );
    const controller = buildEndpoint({ serviceId: "keelarr", name: "Keelarr", containerName: "keelarr", fallbackPort: null, inspect: byName.get("keelarr"), networkDrivers: drivers });
    const hostAddress = hostAddressFrom(settings);
    const apps = {};
    const warnings = [];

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
        warnings.push(`${service.name} is not running.`);
        continue;
      }

      const link = resolveLink(controller, endpoint, { hostAddress });

      if (!link.ok) {
        warnings.push(`Keelarr cannot reach ${service.name}: ${link.reason}`);
        continue;
      }

      let key = null;

      if (service.id === "maintainerr") {
        // Maintainerr has no API key to read.
        apps.maintainerr = { baseUrl: link.baseUrl, key: null, name: service.name };
        continue;
      }

      if (service.id === "tautulli") {
        const text = await this.readContainerFile(settings, service.containerName, "/config/config.ini", { logger: this.logger });
        const parsed = parseTautulliConfig(text);

        if (!parsed.apiEnabled) {
          warnings.push("Tautulli's API is turned off. Turn it on under Settings, Web Interface, in Tautulli.");
          continue;
        }

        key = parsed.apiKey;
      } else {
        key = (await this.readApiKey(settings, service, { logger: this.logger })).key;
      }

      if (!key) {
        warnings.push(`Keelarr could not read ${service.name}'s API key.`);
        continue;
      }

      apps[service.id] = { baseUrl: link.baseUrl, key, name: service.name };
    }

    if (!apps.tautulli) {
      throw new KeelarrError(
        ids.includes("tautulli")
          ? `The newsletter needs Tautulli. ${warnings.find((line) => line.includes("Tautulli")) || ""}`.trim()
          : "The newsletter needs Tautulli, connected to your Plex server. Add it from the Stack page.",
        { statusCode: 409, details: { warnings } }
      );
    }

    return { apps, warnings };
  }

  async listViewers() {
    const settings = await this.loadSettings();
    const [{ apps, warnings }, config, state] = await Promise.all([this.connect(settings), this.readConfig(), this.readState()]);
    const users = await this.tautulli.users(apps.tautulli.baseUrl, apps.tautulli.key);

    if (!users.ok) {
      throw new KeelarrError(users.error, { statusCode: 502 });
    }

    return {
      ok: true,
      warnings,
      viewers: normalizeTautulliUsers(users.data).map((viewer) => this.describeViewer(viewer, config, state))
    };
  }

  /**
   * Why a scheduled run passes over a viewer who chose to get it less often
   * than the operator sends it, or null. A day's slack, so "every two weeks"
   * on a weekly schedule lands on every second run rather than drifting.
   */
  restingReason(record, config, now) {
    const own = normalizeViewerPrefs(record?.prefs, config).cadence;
    const last = Date.parse(record?.lastSentAt || "");

    if (!own || !Number.isFinite(last)) {
      return null;
    }

    const days = cadenceDays(own);
    return now - last < (days - 1) * DAY_MS
      ? `They chose to get it ${own === "monthly" ? "once a month" : "every two weeks"}.`
      : null;
  }

  describeViewer(viewer, config, state) {
    const record = state.users[viewer.id] || {};
    const chosen = config.recipientMode === "all" || config.recipients.includes(viewer.id);
    let status = "included";

    if (!viewer.email) status = "no-email";
    else if (record.unsubscribedAt) status = "unsubscribed";
    else if (!chosen) status = "not-chosen";

    return {
      id: viewer.id,
      name: viewer.name,
      email: viewer.email,
      chosen,
      status,
      lastSentAt: record.lastSentAt || null,
      lastResult: record.lastResult || null,
      choices: describeChoices(record.prefs, config)
    };
  }

  /**
   * Everything shared by every viewer in one run, fetched once: what arrived,
   * who asked for what, and how Plex knows each title.
   */
  async gatherShared({ apps, warnings }, sinceEpoch, { config = null, now = this.now(), tz = "UTC" } = {}) {
    const since = new Date(sinceEpoch).toISOString();
    const tautulli = apps.tautulli;
    const [users, server, recent] = await Promise.all([
      this.tautulli.users(tautulli.baseUrl, tautulli.key),
      this.tautulli.serverInfo(tautulli.baseUrl, tautulli.key),
      this.tautulli.recentlyAdded(tautulli.baseUrl, tautulli.key, 300)
    ]);

    if (!users.ok) {
      throw new KeelarrError(users.error, { statusCode: 502 });
    }

    if (!server.ok) warnings.push("Tautulli did not say which Plex server it watches, so Play buttons are left out.");

    const shared = {
      viewers: normalizeTautulliUsers(users.data),
      serverId: server.ok ? server.data?.pms_identifier || null : null,
      plexIndex: buildPlexIndex(recent.ok ? normalizeRecentlyAdded(recent.data) : []),
      movies: [],
      shows: [],
      requests: new Map(),
      artIndex: new Map(),
      leaving: [],
      upcoming: [],
      sonarr: apps.sonarr || null,
      // Whether each arrivals source answered. A viewer's watermark for a
      // source moves only when it did, so a Radarr outage does not drop that
      // week's movies from the next email.
      moviesOk: false,
      showsOk: false
    };

    let movieList = [];
    let seriesList = [];

    if (apps.radarr) {
      const [history, movies] = await Promise.all([
        this.library.movieHistory(apps.radarr.baseUrl, apps.radarr.key, since),
        this.library.movies(apps.radarr.baseUrl, apps.radarr.key)
      ]);
      if (history.ok) {
        shared.movies = normalizeMovieImports(history.data);
        shared.moviesOk = true;
      } else warnings.push(`Radarr: ${history.error} New movies are left out.`);
      movieList = movies.ok ? movies.data : [];
    } else {
      warnings.push("Radarr is not available, so new movies are left out.");
    }

    if (apps.sonarr) {
      const [history, series] = await Promise.all([
        this.library.episodeHistory(apps.sonarr.baseUrl, apps.sonarr.key, since),
        this.library.series(apps.sonarr.baseUrl, apps.sonarr.key)
      ]);
      if (history.ok) {
        shared.shows = normalizeEpisodeImports(history.data, { since: sinceEpoch });
        shared.showsOk = true;
      } else warnings.push(`Sonarr: ${history.error} New TV is left out.`);
      seriesList = series.ok ? series.data : [];
    } else {
      warnings.push("Sonarr is not available, so new TV is left out.");
    }

    shared.artIndex = buildArtIndex(movieList, seriesList);

    if (apps.maintainerr && config?.sections?.leavingSoon !== false) {
      shared.leaving = await this.gatherLeaving(apps.maintainerr, { movieList, seriesList, now, windowDays: config?.leavingSoonDays ?? 14, warnings });
    }

    if (config?.sections?.comingUp !== false && (apps.sonarr || apps.radarr)) {
      shared.upcoming = await this.gatherUpcoming(apps, { now, tz, warnings });
    }

    if (apps.seerr) {
      const [seerrUsers, requests] = await Promise.all([
        this.seerr.users(apps.seerr.baseUrl, apps.seerr.key),
        this.seerr.requests(apps.seerr.baseUrl, apps.seerr.key)
      ]);
      if (seerrUsers.ok && requests.ok) shared.requests = requestsByPlexUser(seerrUsers.data, requests.data);
      else warnings.push("Seerr did not answer, so requests are not marked.");
    }

    return shared;
  }

  /**
   * The next seven days from Sonarr's and Radarr's calendars, for Coming up.
   * Movies count from their digital or physical release; cinema dates would
   * promise something nobody can watch at home.
   */
  async gatherUpcoming(apps, { now, tz, warnings }) {
    const from = new Date(now).toISOString();
    const to = new Date(now + 7 * DAY_MS).toISOString();
    // Local days, as the normalizers count them; UTC days drop the evening.
    const today = dayKeyIn(tz, now);
    const range = { start: today, end: dayKeyIn(tz, now + 7 * DAY_MS) };
    const [episodes, movies] = await Promise.all([
      apps.sonarr && this.calendar?.sonarr ? this.calendar.sonarr(apps.sonarr.baseUrl, apps.sonarr.key, { from, to }) : null,
      apps.radarr && this.calendar?.radarr ? this.calendar.radarr(apps.radarr.baseUrl, apps.radarr.key, { from, to }) : null
    ]);
    const events = [];

    if (episodes?.ok) events.push(...foldSeasonDrops(normalizeSonarrCalendar(episodes.data, { now, tz, range })).filter((event) => Date.parse(event.start) >= now));
    else if (episodes) warnings.push(`Sonarr's calendar: ${episodes.error} Coming up leaves out TV.`);

    if (movies?.ok) events.push(...normalizeRadarrCalendar(movies.data, { now, tz, range, releases: { cinema: false, digital: true, physical: true } }).filter((event) => event.day >= today));
    else if (movies) warnings.push(`Radarr's calendar: ${movies.error} Coming up leaves out movies.`);

    return events.filter((event) => event.status !== "downloaded");
  }

  /** Maintainerr's removal queue, named and dated. A failure only drops the section. */
  async gatherLeaving(maintainerr, { movieList, seriesList, now, windowDays, warnings }) {
    const collections = await this.maintainerr.collections(maintainerr.baseUrl);

    if (!collections.ok) {
      warnings.push(`Maintainerr: ${collections.error} Leaving soon is left out.`);
      return [];
    }

    const removing = removingCollections(collections.data);
    const mediaByCollection = new Map();

    for (const collection of removing) {
      const media = await this.maintainerr.media(maintainerr.baseUrl, collection.id);
      if (media.ok) mediaByCollection.set(collection.id, Array.isArray(media.data) ? media.data : []);
      else warnings.push(`Maintainerr did not list "${collection.title}": ${media.error}`);
    }

    return normalizeLeavingSoon({ collections: removing, mediaByCollection, movies: movieList, series: seriesList, now, windowDays });
  }

  async gatherViewer({ apps }, shared, viewer, now) {
    const tautulli = apps.tautulli;
    const [history, stats] = await Promise.all([
      this.tautulli.history(tautulli.baseUrl, tautulli.key, viewer.id, isoDate(now - 92 * DAY_MS)),
      this.tautulli.watchStats(tautulli.baseUrl, tautulli.key, viewer.id)
    ]);
    const rows = history.ok ? normalizeHistory(history.data) : [];
    const upNext = [];

    if (shared.sonarr) {
      const { inProgress, upNextCandidates } = findContinueWatching(rows, now);
      const inProgressShows = new Set(inProgress.filter((row) => row.show).map((row) => titleKey(row.show)));

      for (const candidate of upNextCandidates.filter((item) => !inProgressShows.has(titleKey(item.show))).slice(0, 4)) {
        const series = shared.artIndex.get(`show:${titleKey(candidate.show)}`);

        if (!series?.seriesId) continue;

        const episodes = await this.library.episodes(shared.sonarr.baseUrl, shared.sonarr.key, series.seriesId);
        const next = episodes.ok ? findNextEpisode(episodes.data, candidate.season, candidate.episode) : null;

        if (next) upNext.push({ show: candidate.show, showKey: candidate.showKey, ...next });
      }
    }

    // Only when a movie is leaving does it matter whether they finished one
    // long ago, so the full movie history is fetched only then.
    let movieHistory = null;

    if (shared.leaving?.some((item) => item.kind === "movie") && this.tautulli.movieHistory) {
      const all = await this.tautulli.movieHistory(tautulli.baseUrl, tautulli.key, viewer.id);
      movieHistory = all.ok ? normalizeHistory(all.data) : null;
    }

    return {
      history: rows,
      movieHistory,
      stats: stats.ok ? normalizeWatchStats(stats.data) : null,
      upNext
    };
  }

  viewerWindows(record, config, now) {
    const at = (value) => viewerSince({ lastSentAt: value, cadence: config.cadence, now });
    const lastSentAt = record?.lastSentAt;
    return {
      since: at(lastSentAt),
      moviesSince: at(record?.moviesSentAt ?? lastSentAt),
      showsSince: at(record?.showsSentAt ?? lastSentAt)
    };
  }

  buildEmail({ viewer, shared, perViewer, config, settings, state, secrets, now }) {
    const record = state.users[viewer.id] || {};
    const windows = this.viewerWindows(record, config, now);
    const model = composeNewsletter({
      viewer,
      ...windows,
      now,
      tz: settings.tz,
      config: configForViewer(config, record.prefs),
      leaving: shared.leaving || [],
      upcoming: shared.upcoming || [],
      movies: shared.movies,
      shows: shared.shows,
      requests: shared.requests.get(viewer.id) || null,
      history: perViewer.history,
      movieHistory: perViewer.movieHistory,
      stats: perViewer.stats,
      upNext: perViewer.upNext,
      artIndex: shared.artIndex,
      plexIndex: shared.plexIndex,
      serverId: shared.serverId
    });
    const stopUrl = unsubscribeUrl(config.publicUrl, secrets.signingKey, viewer.id);
    const options = {
      unsubscribeUrl: stopUrl,
      preferencesUrl: preferencesUrl(config.publicUrl, secrets.signingKey, viewer.id),
      replyToStop: !stopUrl
    };

    return {
      model,
      unsubscribeUrl: stopUrl,
      html: renderNewsletterHtml(model, options),
      text: renderNewsletterText(model, options)
    };
  }

  oldestSince(viewers, config, state, now) {
    return Math.min(
      now - 7 * DAY_MS,
      ...viewers.flatMap((viewer) => Object.values(this.viewerWindows(state.users[viewer.id], config, now)))
    );
  }

  /** One viewer's email exactly as it would be sent now, without sending it. */
  async preview(viewerId) {
    const settings = await this.loadSettings();
    const [connection, config, state, secrets] = await Promise.all([this.connect(settings), this.readConfig(), this.readState(), this.readSecrets()]);
    const now = this.now();
    const users = await this.tautulli.users(connection.apps.tautulli.baseUrl, connection.apps.tautulli.key);

    if (!users.ok) {
      throw new KeelarrError(`Tautulli did not list the viewers: ${users.error}`, { statusCode: 502 });
    }

    const viewer = normalizeTautulliUsers(users.data).find((item) => item.id === String(viewerId));

    if (!viewer) {
      throw new KeelarrError("That viewer is not on this Plex server.", { statusCode: 404 });
    }

    const shared = await this.gatherShared(connection, this.oldestSince([viewer], config, state, now), { config, now, tz: settings.tz });
    const perViewer = await this.gatherViewer(connection, shared, viewer, now);
    const email = this.buildEmail({ viewer, shared, perViewer, config, settings, state, secrets, now });

    return {
      ok: true,
      viewer: { id: viewer.id, name: viewer.name },
      subject: email.model.subject,
      isEmpty: email.model.isEmpty,
      html: email.html,
      warnings: connection.warnings
    };
  }

  /** One viewer's email, sent to the operator rather than to the viewer. */
  async sendTest({ viewerId, to } = {}) {
    const config = await this.readConfig();
    const address = String(to || config.replyTo || config.fromAddress || "").trim();

    if (!/^[^\s@]+@[^\s@]+$/.test(address)) {
      throw new KeelarrError("Give an address to send the test to.", { statusCode: 400 });
    }

    const { password } = await this.smtpPassword();
    const problems = findConfigProblems(config, { hasPassword: Boolean(password) });

    if (problems.length) {
      throw new KeelarrError(problems.join(" "), { statusCode: 400 });
    }

    const preview = await this.preview(viewerId);
    const mailer = this.createMailer(config, password);

    try {
      await mailer.send({ to: address, subject: `[Test] ${preview.subject}`, html: preview.html, text: "This is a test of the Keelarr newsletter. Open it in an app that shows HTML." });
      return { ok: true, message: `Sent ${preview.viewer.name}'s email to ${address}.` };
    } catch (error) {
      this.logger.warn("newsletter.test_failed", { code: error?.code || null });
      throw new KeelarrError(describeSmtpError(error), { statusCode: 502 });
    } finally {
      mailer.close();
    }
  }

  /* ---------------------------------------------------------------- sends */

  startSend({ trigger = "manual" } = {}) {
    const job = this.jobs.create({
      kind: "newsletter",
      subject: { serviceId: "newsletter", trigger },
      steps: [
        { name: "gather", label: "Read Tautulli, Seerr, Radarr, Sonarr and Maintainerr" },
        { name: "send", label: "Send each viewer's email" }
      ]
    });

    this.updateState((current) => ({ ...current, lastJobId: job.id })).catch(() => {});

    return this.jobs.start(job, (ctx) => this.runSend(ctx, { trigger }));
  }

  async runSend(ctx, { trigger }) {
    const settings = await this.loadSettings();
    const config = await this.readConfig();
    const { password } = await this.smtpPassword();
    const problems = findConfigProblems(config, { hasPassword: Boolean(password) });

    if (problems.length) {
      throw new KeelarrError(problems.join(" "), { statusCode: 400 });
    }

    const secrets = await this.readSecrets();
    const now = this.now();
    let connection;
    let shared;
    let recipients;

    await ctx.step("gather", async () => {
      connection = await this.connect(settings);
      const state = await this.readState();
      const usersResult = await this.tautulli.users(connection.apps.tautulli.baseUrl, connection.apps.tautulli.key);

      // An empty list here would read as "nobody chosen" and quietly use up
      // a scheduled run.
      if (!usersResult.ok) {
        throw new KeelarrError(`Tautulli did not list the viewers: ${usersResult.error}`, { statusCode: 502 });
      }

      const viewers = normalizeTautulliUsers(usersResult.data);
      recipients = viewers.filter((viewer) => this.describeViewer(viewer, config, state).status === "included");
      shared = await this.gatherShared(connection, this.oldestSince(recipients, config, state, now), { config, now, tz: settings.tz });
      const warnings = connection.warnings.length ? ` ${connection.warnings.join(" ")}` : "";
      return { detail: `${recipients.length} viewer${recipients.length === 1 ? "" : "s"} to send to.${warnings}` };
    });

    const outcome = { sent: [], skipped: [], later: [], failed: [] };

    await ctx.step("send", async () => {
      if (recipients.length === 0) {
        return { detail: "Nobody is chosen to receive it. Pick viewers in Newsletter settings." };
      }

      const mailer = this.createMailer(config, password);

      try {
        for (const viewer of recipients) {
          const state = await this.readState();
          let result;

          // They may have clicked Unsubscribe while earlier viewers were
          // being sent to.
          if (state.users[viewer.id]?.unsubscribedAt) continue;

          const resting = trigger === "scheduled" ? this.restingReason(state.users[viewer.id], config, now) : null;

          try {
            if (resting) {
              outcome.later.push(viewer.name);
              result = { at: new Date(now).toISOString(), outcome: "skipped", reason: resting };
            } else {
              const perViewer = await this.gatherViewer(connection, shared, viewer, now);
              const email = this.buildEmail({ viewer, shared, perViewer, config, settings, state, secrets, now });

              if (email.model.isEmpty && config.skipEmpty) {
                outcome.skipped.push(viewer.name);
                result = { at: new Date(now).toISOString(), outcome: "skipped", reason: "Nothing new for them." };
              } else {
                await mailer.send({ to: viewer.email, subject: email.model.subject, html: email.html, text: email.text, unsubscribeUrl: email.unsubscribeUrl });
                outcome.sent.push(viewer.name);
                result = { at: new Date(now).toISOString(), outcome: "sent" };
              }
            }
          } catch (error) {
            outcome.failed.push(viewer.name);
            result = { at: new Date(now).toISOString(), outcome: "failed", reason: error?.code ? describeSmtpError(error) : error.message };
            this.logger.warn("newsletter.viewer_failed", { viewerId: viewer.id, code: error?.code || null, message: error?.code ? null : error.message });
          }

          // The watermark moves only on a send: a skipped viewer's next email
          // still covers everything since the last one they actually got.
          await this.updateState((current) => {
            const record = current.users[viewer.id] || {};
            const sent = result.outcome === "sent";
            const at = new Date(now).toISOString();
            const previous = record.lastSentAt || null;
            return {
              ...current,
              users: {
                ...current.users,
                [viewer.id]: {
                  ...record,
                  lastSentAt: sent ? at : previous,
                  moviesSentAt: sent && shared.moviesOk ? at : (record.moviesSentAt ?? previous),
                  showsSentAt: sent && shared.showsOk ? at : (record.showsSentAt ?? previous),
                  lastResult: result
                }
              }
            };
          });
        }
      } finally {
        mailer.close();
      }

      const parts = [`Sent ${outcome.sent.length}`];
      if (outcome.skipped.length) parts.push(`skipped ${outcome.skipped.length} with nothing new`);
      if (outcome.later.length) parts.push(`held ${outcome.later.length} who chose to get it less often`);
      if (outcome.failed.length) parts.push(`failed for ${outcome.failed.join(", ")}`);
      const detail = `${parts.join(", ")}.`;

      if (outcome.failed.length && outcome.sent.length === 0) {
        throw new KeelarrError(detail);
      }

      return { detail };
    });

    await this.appendActivity({
      kind: "newsletter",
      level: outcome.failed.length ? "warn" : "info",
      message: `Newsletter (${trigger}): sent ${outcome.sent.length}, skipped ${outcome.skipped.length}, failed ${outcome.failed.length}.`
    }).catch(() => {});

    return outcome;
  }

  /* ------------------------------------------------------------- schedule */

  startSchedule({ tickMs = 60_000, setIntervalImpl = setInterval } = {}) {
    const timer = setIntervalImpl(() => {
      this.runTick().catch((error) => this.logger.warn("newsletter.tick_failed", { message: error.message }));
    }, tickMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async runTick({ now = this.now(), toleranceMs = NEWSLETTER_TOLERANCE_MS } = {}) {
    if (this.tickInProgress) {
      return { ran: false, reason: "tick-in-progress" };
    }

    this.tickInProgress = true;

    try {
      const [settings, config, state] = await Promise.all([this.loadSettings(), this.readConfig(), this.readState()]);
      const decision = decideNewsletterRun({ now, config, tz: settings.tz, state, toleranceMs });

      if (!decision.run) {
        return { ran: false, reason: decision.reason };
      }

      if (this.jobs.list().some((job) => job.kind === "newsletter" && job.status === "running")) {
        return { ran: false, reason: "already-sending" };
      }

      // Claimed before the job starts, so the ticks that fire while it runs
      // do not start it again.
      await this.updateState((current) => ({ ...current, lastWindowKey: decision.windowKey, lastRunAt: new Date(now).toISOString() }));
      const job = this.startSend({ trigger: "scheduled" });
      return { ran: true, jobId: job.id };
    } finally {
      this.tickInProgress = false;
    }
  }

  /* ---------------------------------------------------------- unsubscribe */

  async checkUnsubscribe(viewerId, token) {
    const secrets = await this.readSecrets();
    return verifyViewerToken(secrets.signingKey, "unsubscribe", String(viewerId || ""), token);
  }

  async unsubscribe(viewerId, token) {
    if (!(await this.checkUnsubscribe(viewerId, token))) {
      return { ok: false };
    }

    const id = String(viewerId);
    await this.updateState((current) => ({
      ...current,
      users: { ...current.users, [id]: { ...(current.users[id] || {}), unsubscribedAt: new Date(this.now()).toISOString() } }
    }));
    await this.appendActivity({ kind: "newsletter", level: "info", message: `A viewer unsubscribed from the newsletter (Plex user ${id}).` }).catch(() => {});

    const [config, secrets] = await Promise.all([this.readConfig(), this.readSecrets()]);
    return { ok: true, server: config.serverName || "Plex", preferencesPath: preferencesPath(secrets.signingKey, id) };
  }

  /* ---------------------------------------------------- viewer preferences */

  async checkPreferences(viewerId, token) {
    const secrets = await this.readSecrets();
    return verifyViewerToken(secrets.signingKey, "preferences", String(viewerId || ""), token);
  }

  /** What the preferences page shows one viewer, or null for a bad link. */
  async describePreferences(viewerId, token) {
    if (!(await this.checkPreferences(viewerId, token))) {
      return null;
    }

    const [config, state] = await Promise.all([this.readConfig(), this.readState()]);
    const record = state.users[String(viewerId)] || {};
    const prefs = normalizeViewerPrefs(record.prefs, config);

    return {
      server: config.serverName || "Plex",
      accent: config.accentColor,
      subscribed: !record.unsubscribedAt,
      serverCadence: config.cadence,
      cadence: prefs.cadence || config.cadence,
      cadenceOptions: viewerCadenceOptions(config.cadence),
      sections: SECTION_IDS.filter((id) => config.sections[id]).map((id) => ({ id, label: SECTION_LABELS[id], on: prefs.sections[id] !== false }))
    };
  }

  /**
   * Saves what the viewer chose. Only the fields the page offers are read, and
   * each is checked against what the operator allows.
   */
  async savePreferences(viewerId, token, form = {}) {
    if (!(await this.checkPreferences(viewerId, token))) {
      return { ok: false };
    }

    const id = String(viewerId);
    const config = await this.readConfig();
    const offered = SECTION_IDS.filter((section) => config.sections[section]);
    const chosen = new Set([].concat(form.sections ?? []).map(String));
    // A section the operator has off is not on the page, so the viewer's
    // earlier choice for it is kept rather than lost on this save.
    const stored = normalizeViewerPrefs((await this.readState()).users[id]?.prefs, config).sections;
    const prefs = normalizeViewerPrefs({
      cadence: String(form.cadence || ""),
      sections: { ...stored, ...Object.fromEntries(offered.map((section) => [section, chosen.has(section)])) }
    }, config);
    const subscribed = form.subscribed === "on" || form.subscribed === true;
    let changedSubscription = false;

    await this.updateState((current) => {
      const { unsubscribedAt, ...rest } = current.users[id] || {};
      changedSubscription = Boolean(unsubscribedAt) === subscribed;
      return {
        ...current,
        users: {
          ...current.users,
          [id]: {
            ...rest,
            prefs,
            ...(subscribed ? {} : { unsubscribedAt: unsubscribedAt || new Date(this.now()).toISOString() })
          }
        }
      };
    });

    if (changedSubscription) {
      await this.appendActivity({
        kind: "newsletter",
        level: "info",
        message: `A viewer ${subscribed ? "turned the newsletter back on" : "unsubscribed from the newsletter"} (Plex user ${id}).`
      }).catch(() => {});
    }

    return { ok: true, server: config.serverName || "Plex", subscribed };
  }

  /** The operator putting someone back on the list, from settings. */
  async resubscribe(viewerId) {
    const id = String(viewerId);
    await this.updateState((current) => {
      const { unsubscribedAt: _removed, ...rest } = current.users[id] || {};
      return { ...current, users: { ...current.users, [id]: rest } };
    });
    return { ok: true };
  }
}
