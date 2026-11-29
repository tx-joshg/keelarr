import test from "node:test";
import assert from "node:assert/strict";

import { normalizeNewsletterConfig, findConfigProblems, defaultNewsletterConfig } from "../src/lib/newsletter/config.js";
import { decideNewsletterRun, describeNextNewsletter } from "../src/lib/newsletter/schedule.js";
import { signViewerToken, verifyViewerToken, unsubscribeUrl } from "../src/lib/newsletter/tokens.js";
import {
  artworkUrl,
  buildArtIndex,
  findNextEpisode,
  normalizeEpisodeImports,
  normalizeHistory,
  normalizeMovieImports,
  normalizeRecentlyAdded,
  normalizeTautulliUsers,
  normalizeWatchStats,
  parseTautulliConfig,
  requestsByPlexUser,
  titleKey
} from "../src/lib/newsletter/sources.js";
import { createMailer } from "../src/lib/newsletter/mailer.js";
import {
  buildPlexIndex,
  composeNewsletter,
  describeEpisodes,
  findContinueWatching,
  plexUrl,
  viewerSince
} from "../src/lib/newsletter/compose.js";
import { renderNewsletterHtml, renderNewsletterText } from "../src/lib/newsletter/render.js";
import { NewsletterService } from "../src/lib/app-services/newsletter-service.js";
import { JobRegistry } from "../src/lib/jobs.js";

const DAY = 24 * 60 * 60 * 1000;
// Sunday 29 November 2026, 09:05 in Chicago (UTC-6).
const SUNDAY_0905 = Date.parse("2026-11-29T15:05:00Z");
const silentLogger = { child: () => silentLogger, info() {}, warn() {}, error() {}, debug() {} };

function config(overrides = {}) {
  return normalizeNewsletterConfig({ enabled: true, smtpHost: "smtp.example.com", fromAddress: "plex@example.com", ...overrides });
}

/* ------------------------------------------------------------------ config */

test("the newsletter is off and addressed to nobody until set up", () => {
  const normalized = normalizeNewsletterConfig({});
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.recipientMode, "chosen");
  assert.deepEqual(normalized.recipients, []);
  assert.deepEqual(normalized, normalizeNewsletterConfig(defaultNewsletterConfig));
});

test("config rejects values that would break an email or a header", () => {
  const normalized = normalizeNewsletterConfig({
    accentColor: "red;background:url(x)",
    serverName: "Plex\r\nBcc: someone@example.com",
    publicUrl: "javascript:alert(1)",
    seerrPublicUrl: "https://requests.example.com/",
    day: 9,
    time: "25:00",
    maxItems: 500,
    sections: { stats: false }
  });

  assert.equal(normalized.accentColor, "#e3263b");
  assert.equal(normalized.serverName.includes("\n"), false);
  assert.equal(normalized.publicUrl, "");
  assert.equal(normalized.seerrPublicUrl, "https://requests.example.com");
  assert.equal(normalized.day, 0);
  assert.equal(normalized.time, "09:00");
  assert.equal(normalized.maxItems, 8);
  assert.equal(normalized.sections.stats, false);
  assert.equal(normalized.sections.hero, true);
});

test("a username with no password is a problem; no username is a relay and is not", () => {
  assert.deepEqual(findConfigProblems(config({ smtpUser: "me" }), { hasPassword: false }), ["Add the SMTP password."]);
  assert.deepEqual(findConfigProblems(config(), { hasPassword: false }), []);
  assert.equal(findConfigProblems(normalizeNewsletterConfig({}), { hasPassword: false }).length, 2);
});

/* ---------------------------------------------------------------- schedule */

test("sends on the chosen weekday inside the window, once", () => {
  const base = { now: SUNDAY_0905, config: config(), tz: "America/Chicago" };

  assert.deepEqual(decideNewsletterRun({ ...base, state: {} }), { run: true, windowKey: "2026-11-29" });
  assert.equal(decideNewsletterRun({ ...base, state: { lastWindowKey: "2026-11-29" } }).reason, "already-ran");
  assert.equal(decideNewsletterRun({ ...base, now: SUNDAY_0905 - DAY, state: {} }).reason, "outside-window");
  assert.equal(decideNewsletterRun({ ...base, now: SUNDAY_0905 + 40 * 60_000, state: {} }).reason, "outside-window");
  assert.equal(decideNewsletterRun({ ...base, config: config({ enabled: false }), state: {} }).reason, "disabled");
});

test("every two weeks waits for the second week; monthly is the first of that weekday", () => {
  const lastWeek = new Date(SUNDAY_0905 - 7 * DAY).toISOString();
  const twoWeeks = new Date(SUNDAY_0905 - 14 * DAY).toISOString();
  const biweekly = config({ cadence: "biweekly" });

  assert.equal(decideNewsletterRun({ now: SUNDAY_0905, config: biweekly, tz: "America/Chicago", state: { lastRunAt: lastWeek } }).reason, "not-this-week");
  assert.equal(decideNewsletterRun({ now: SUNDAY_0905, config: biweekly, tz: "America/Chicago", state: { lastRunAt: twoWeeks } }).run, true);

  // 29 November is the fifth Sunday; 6 December is the first of its month.
  const monthly = config({ cadence: "monthly" });
  assert.equal(decideNewsletterRun({ now: SUNDAY_0905, config: monthly, tz: "America/Chicago", state: {} }).reason, "not-this-week");
  assert.equal(decideNewsletterRun({ now: SUNDAY_0905 + 7 * DAY, config: monthly, tz: "America/Chicago", state: {} }).run, true);
  assert.equal(describeNextNewsletter({ now: SUNDAY_0905 + DAY, config: monthly, tz: "America/Chicago", state: {} }), "2026-12-06T15:00:00.000Z");
});

/* ------------------------------------------------------------------ tokens */

test("an unsubscribe link works for its own viewer and nobody else", () => {
  const key = "k".repeat(64);
  const token = signViewerToken(key, "unsubscribe", "42");

  assert.equal(verifyViewerToken(key, "unsubscribe", "42", token), true);
  assert.equal(verifyViewerToken(key, "unsubscribe", "43", token), false);
  assert.equal(verifyViewerToken(key, "preferences", "42", token), false);
  assert.equal(verifyViewerToken("x".repeat(64), "unsubscribe", "42", token), false);
  assert.equal(verifyViewerToken(key, "unsubscribe", "42", ""), false);
  assert.equal(unsubscribeUrl("", key, "42"), null);
  assert.match(unsubscribeUrl("https://keelarr.example.com", key, "42"), /^https:\/\/keelarr\.example\.com\/newsletter\/unsubscribe\?u=42&t=/);
});

/* ----------------------------------------------------------------- sources */

test("reads Tautulli's API key and notices when its API is off", () => {
  assert.deepEqual(parseTautulliConfig("[General]\napi_enabled = 1\napi_key = 0123456789abcdef0123456789abcdef\n"), {
    apiKey: "0123456789abcdef0123456789abcdef",
    apiEnabled: true
  });
  assert.equal(parseTautulliConfig("api_enabled = 0\napi_key = 0123456789abcdef0123456789abcdef").apiEnabled, false);
  assert.equal(parseTautulliConfig(null).apiKey, null);
});

test("Tautulli users: the server's Local user and removed users are not viewers", () => {
  const viewers = normalizeTautulliUsers([
    { user_id: 0, username: "Local", is_active: 1 },
    { user_id: 11, username: "sam", friendly_name: "Sam Lee", email: "sam@example.com", is_active: 1 },
    { user_id: 12, username: "gone", email: "gone@example.com", is_active: 0 },
    { user_id: 13, username: "noemail", email: "", is_active: 1 }
  ]);

  assert.deepEqual(viewers.map((viewer) => viewer.id), ["11", "13"]);
  assert.equal(viewers[0].name, "Sam Lee");
  assert.equal(viewers[1].email, null);
});

const poster = (path) => [{ coverType: "poster", remoteUrl: `https://image.tmdb.org/t/p/original/${path}.jpg` }, { coverType: "fanart", remoteUrl: `https://image.tmdb.org/t/p/original/${path}-bg.jpg` }];

test("new movies leave out upgrades and use small TMDB artwork", () => {
  const movies = normalizeMovieImports([
    { eventType: "downloadFolderImported", movieId: 1, date: "2026-11-26T10:00:00Z", movie: { title: "Night Freight", year: 2026, tmdbId: 501, genres: ["Thriller"], images: poster("nf") } },
    { eventType: "downloadFolderImported", movieId: 2, date: "2026-11-27T10:00:00Z", movie: { title: "Old Favourite", year: 1999, tmdbId: 502, images: [] } },
    { eventType: "movieFileDeleted", movieId: 2, date: "2026-11-27T10:00:00Z", data: { reason: "Upgrade" } },
    { eventType: "grabbed", movieId: 3, date: "2026-11-27T10:00:00Z", movie: { title: "Not Yet", tmdbId: 503 } }
  ]);

  assert.deepEqual(movies.map((movie) => movie.title), ["Night Freight"]);
  assert.equal(movies[0].poster, "https://image.tmdb.org/t/p/w342/nf.jpg");
  assert.equal(movies[0].backdrop, "https://image.tmdb.org/t/p/w780/nf-bg.jpg");
  assert.equal(artworkUrl([{ coverType: "poster", remoteUrl: "/MediaCover/1/poster.jpg" }], "poster", 342), null);
});

test("a title that arrived and was then upgraded still counts as new, from its first arrival", () => {
  const movies = normalizeMovieImports([
    { eventType: "downloadFolderImported", movieId: 4, date: "2026-11-24T10:00:00Z", movie: { title: "Kite Season", tmdbId: 504, images: [] } },
    { eventType: "downloadFolderImported", movieId: 4, date: "2026-11-27T10:00:00Z", movie: { title: "Kite Season", tmdbId: 504, images: [] } },
    { eventType: "movieFileDeleted", movieId: 4, date: "2026-11-27T10:00:01Z", data: { reason: "Upgrade" } }
  ]);

  assert.deepEqual(movies.map((movie) => [movie.title, movie.importedAt]), [["Kite Season", Date.parse("2026-11-24T10:00:00Z")]]);

  const series = { title: "Harbor Lights", tvdbId: 900, images: [] };
  const episode = { seasonNumber: 1, episodeNumber: 1, title: "Pilot" };
  const shows = normalizeEpisodeImports([
    { eventType: "downloadFolderImported", seriesId: 7, episodeId: 71, date: "2026-11-24T10:00:00Z", series, episode },
    { eventType: "downloadFolderImported", seriesId: 7, episodeId: 71, date: "2026-11-27T10:00:00Z", series, episode },
    { eventType: "episodeFileDeleted", seriesId: 7, episodeId: 71, date: "2026-11-27T10:00:00Z", data: { reason: "Upgrade" } }
  ]);

  assert.equal(shows.length, 1);
  assert.equal(shows[0].episodes.length, 1);
});

test("new episodes are grouped by show and described the short way", () => {
  const series = { title: "Harbor Lights", tvdbId: 900, added: "2025-01-01T00:00:00Z", images: poster("hl") };
  const shows = normalizeEpisodeImports([1, 2, 3, 4].map((number) => ({
    eventType: "downloadFolderImported",
    seriesId: 7,
    episodeId: 70 + number,
    date: `2026-11-2${number}T10:00:00Z`,
    series,
    episode: { seasonNumber: 2, episodeNumber: number, title: `Ep ${number}` }
  })), { since: Date.parse("2026-11-22T00:00:00Z") });

  assert.equal(shows.length, 1);
  assert.equal(shows[0].isNewSeries, false);
  assert.equal(describeEpisodes(shows[0].episodes), "S2 E1–E4");
  assert.equal(describeEpisodes([{ season: 1, episode: 5 }]), "S1 E5");
  assert.equal(describeEpisodes([{ season: 1, episode: 8 }, { season: 2, episode: 1 }]), "2 new episodes");
});

test("requests line up with Plex users through Seerr's plexId", () => {
  const map = requestsByPlexUser(
    { results: [{ id: 3, plexId: 11 }] },
    { results: [
      { type: "movie", media: { tmdbId: 501 }, requestedBy: { id: 3 } },
      { type: "tv", media: { tvdbId: 900, tmdbId: 1900 }, requestedBy: { id: 3 } },
      { type: "movie", media: { tmdbId: 999 }, requestedBy: { id: 4 } }
    ] }
  );

  assert.deepEqual([...map.get("11")].sort(), ["movie:501", "tv:tmdb:1900", "tv:tvdb:900"]);
  assert.equal(map.has("4"), false);
});

test("the next episode is the first one after with a file, skipping specials", () => {
  const episodes = [
    { seasonNumber: 0, episodeNumber: 1, hasFile: true },
    { seasonNumber: 1, episodeNumber: 4, hasFile: true },
    { seasonNumber: 1, episodeNumber: 5, hasFile: false },
    { seasonNumber: 1, episodeNumber: 6, hasFile: true, title: "Six" }
  ];

  assert.deepEqual(findNextEpisode(episodes, 1, 4), { season: 1, episode: 6, title: "Six" });
  assert.equal(findNextEpisode(episodes, 1, 6), null);
});

/* ----------------------------------------------------------------- compose */

function historyRow(overrides) {
  return {
    date: Math.floor((SUNDAY_0905 - 2 * DAY) / 1000),
    rating_key: "100",
    grandparent_rating_key: "",
    media_type: "movie",
    title: "The Quiet Year",
    year: 2025,
    percent_complete: 55,
    watched_status: 0,
    play_duration: 3600,
    ...overrides
  };
}

function sampleInputs() {
  const since = SUNDAY_0905 - 7 * DAY;
  const movies = normalizeMovieImports([
    { eventType: "downloadFolderImported", movieId: 1, date: "2026-11-26T10:00:00Z", movie: { title: "Night Freight", year: 2026, tmdbId: 501, genres: ["Thriller"], overview: "A crew finds a car on no manifest.", images: poster("nf") } },
    { eventType: "downloadFolderImported", movieId: 2, date: "2026-11-27T10:00:00Z", movie: { title: "Kite Season", year: 2026, tmdbId: 502, genres: ["Family"], images: poster("ks") } }
  ]);
  const shows = normalizeEpisodeImports([
    { eventType: "downloadFolderImported", seriesId: 7, episodeId: 71, date: "2026-11-28T10:00:00Z", series: { title: "Harbor Lights", tvdbId: 900, added: "2025-01-01T00:00:00Z", images: poster("hl") }, episode: { seasonNumber: 2, episodeNumber: 1 } }
  ], { since });
  const history = normalizeHistory({ data: [
    historyRow({}),
    historyRow({ rating_key: "201", grandparent_rating_key: "200", media_type: "episode", title: "Ep", grandparent_title: "Harbor Lights", parent_media_index: 1, media_index: 6, percent_complete: 100, watched_status: 1, date: Math.floor((SUNDAY_0905 - 3 * DAY) / 1000) })
  ] });

  return {
    viewer: { id: "11", name: "Sam Lee", email: "sam@example.com" },
    since,
    now: SUNDAY_0905,
    tz: "America/Chicago",
    config: config({ serverName: "Goble Family Plex", seerrPublicUrl: "https://requests.example.com" }),
    movies,
    shows,
    requests: new Set(["movie:501"]),
    history,
    stats: normalizeWatchStats([{ query_days: 90, total_time: 219600, total_plays: 84 }, { query_days: 180, total_time: 405720, total_plays: 150 }, { query_days: 0, total_time: 4492800, total_plays: 2310 }]),
    upNext: [{ show: "Copperline", showKey: "300", season: 1, episode: 5 }],
    artIndex: buildArtIndex([{ title: "The Quiet Year", year: 2025, tmdbId: 600, images: poster("qy") }], [{ id: 9, title: "Copperline", images: poster("cl") }]),
    plexIndex: buildPlexIndex(normalizeRecentlyAdded({ recently_added: [{ media_type: "movie", rating_key: "555", title: "Night Freight", year: 2026 }] })),
    serverId: "abc123"
  };
}

test("a request that arrived leads the email and its subject", () => {
  const model = composeNewsletter(sampleInputs());

  assert.equal(model.hero.title, "Night Freight");
  assert.equal(model.hero.tag, "You asked for this");
  assert.equal(model.hero.url, plexUrl("abc123", "555"));
  assert.equal(model.subject, "Sam, Night Freight is ready, plus 2 new arrivals");
  assert.deepEqual(model.newMovies.items.map((item) => item.title), ["Kite Season"]);
  // Plex has not indexed it yet, so the link falls back to its Seerr page.
  assert.equal(model.newMovies.items[0].url, "https://requests.example.com/movie/502");
  assert.equal(model.newTv.items[0].badge, "New episode");
  assert.equal(model.isEmpty, false);
});

test("continue watching has what they left half-done and the next episode waiting", () => {
  const model = composeNewsletter(sampleInputs());

  assert.deepEqual(model.continueWatching.items.map((item) => item.caption), ["Movie · 55% watched", "Up next · S1 E5"]);
  assert.equal(model.continueWatching.items[0].image, "https://image.tmdb.org/t/p/w780/qy-bg.jpg");

  const { upNextCandidates } = findContinueWatching(sampleInputs().history, SUNDAY_0905);
  assert.deepEqual(upNextCandidates.map((item) => [item.show, item.season, item.episode]), [["Harbor Lights", 1, 6]]);
});

test("stats compare with their own previous 90 days", () => {
  const { stats } = composeNewsletter(sampleInputs());

  assert.equal(stats.last90.hours, "61");
  assert.equal(stats.last90.plays, 84);
  assert.equal(stats.last90.changePct, 18);
  assert.equal(stats.allTime.hours, "1,248");
  assert.equal(stats.weeks.length, 13);
  assert.ok(stats.facts.some((fact) => fact.label === "When you watch most"));
});

test("nothing new and nothing half-watched is an empty email; turned-off sections stay out", () => {
  const empty = composeNewsletter({ ...sampleInputs(), movies: [], shows: [], history: [], upNext: [] });
  assert.equal(empty.isEmpty, true);

  const trimmed = composeNewsletter({ ...sampleInputs(), config: config({ sections: { stats: false, hero: false } }) });
  assert.equal(trimmed.stats, null);
  assert.equal(trimmed.hero, null);
  assert.equal(trimmed.newMovies.items.length, 2);
});

test("a viewer's window starts at their last email, never more than 35 days back", () => {
  assert.equal(viewerSince({ lastSentAt: null, cadence: "weekly", now: SUNDAY_0905 }), SUNDAY_0905 - 7 * DAY);
  assert.equal(viewerSince({ lastSentAt: new Date(SUNDAY_0905 - 3 * DAY).toISOString(), cadence: "weekly", now: SUNDAY_0905 }), SUNDAY_0905 - 3 * DAY);
  assert.equal(viewerSince({ lastSentAt: "2020-01-01T00:00:00Z", cadence: "weekly", now: SUNDAY_0905 }), SUNDAY_0905 - 35 * DAY);
});

/* ------------------------------------------------------------------ render */

test("the HTML escapes titles and carries the unsubscribe link; the text copy matches", () => {
  const inputs = sampleInputs();
  inputs.movies[1].title = `<script>alert("x")</script>`;
  const model = composeNewsletter(inputs);
  const html = renderNewsletterHtml(model, { unsubscribeUrl: "https://keelarr.example.com/newsletter/unsubscribe?u=11&t=abc" });
  const text = renderNewsletterText(model, { unsubscribeUrl: "https://keelarr.example.com/newsletter/unsubscribe?u=11&t=abc" });

  assert.equal(html.includes("<script>"), false);
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("newsletter/unsubscribe?u=11&amp;t=abc"));
  assert.ok(html.includes("Kite Season"));
  assert.ok(text.includes("Unsubscribe: https://keelarr.example.com/newsletter/unsubscribe?u=11&t=abc"));
  assert.ok(renderNewsletterText(model, { replyToStop: true }).includes("Reply to this email"));
});

/* ----------------------------------------------------------------- service */

function stubService({ state = { users: {} }, configOverrides = {}, sendImpl = null, tautulliMissing = false, libraryOverrides = {} } = {}) {
  const sent = [];
  let currentState = { lastWindowKey: null, lastRunAt: null, lastJobId: null, ...state };
  const settings = {
    tz: "America/Chicago",
    hostUrl: "http://nas.local",
    selectedServiceIds: tautulliMissing ? ["radarr"] : ["tautulli", "radarr"],
    services: {
      tautulli: { id: "tautulli", name: "Tautulli", containerName: "tautulli", port: 8181 },
      radarr: { id: "radarr", name: "Radarr", containerName: "radarr", port: 7878 }
    }
  };
  const inspect = (name, ip) => ({
    Name: `/${name}`,
    State: { Running: true },
    HostConfig: { NetworkMode: "media" },
    NetworkSettings: { Networks: { media: { IPAddress: ip } }, Ports: {} },
    Config: { ExposedPorts: {} }
  });
  const inputs = sampleInputs();

  const service = new NewsletterService({
    logger: silentLogger,
    jobs: new JobRegistry({ logger: silentLogger }),
    loadSettingsImpl: async () => settings,
    appendActivityImpl: async () => {},
    inspectContainersImpl: async () => [inspect("tautulli", "172.20.0.2"), inspect("radarr", "172.20.0.3"), inspect("keelarr", "172.20.0.9")],
    inspectNetworkDriversImpl: async () => new Map([["media", "bridge"]]),
    readContainerFileImpl: async () => "[General]\napi_enabled = 1\napi_key = 0123456789abcdef0123456789abcdef\n",
    readApiKeyImpl: async () => ({ key: "radarrkey" }),
    readConfigImpl: async () => config({ recipients: ["11", "12"], publicUrl: "https://keelarr.example.com", ...configOverrides }),
    readStateImpl: async () => structuredClone(currentState),
    writeStateImpl: async (next) => { currentState = next; },
    readSecretsImpl: async () => ({ signingKey: "s".repeat(64), smtpPassword: "pw" }),
    writeSecretsImpl: async () => {},
    tautulliApiImpl: {
      users: async () => ({ ok: true, data: [
        { user_id: 11, username: "sam", friendly_name: "Sam", email: "sam@example.com", is_active: 1 },
        { user_id: 12, username: "jo", friendly_name: "Jo", email: "jo@example.com", is_active: 1 },
        { user_id: 13, username: "riley", friendly_name: "Riley", email: "riley@example.com", is_active: 1 }
      ] }),
      serverInfo: async () => ({ ok: true, data: { pms_identifier: "abc123" } }),
      recentlyAdded: async () => ({ ok: true, data: { recently_added: [] } }),
      history: async (_base, _key, userId) => ({ ok: true, data: { data: userId === "11" ? [historyRow({})] : [] } }),
      watchStats: async () => ({ ok: true, data: [] })
    },
    seerrApiImpl: {},
    libraryApiImpl: {
      movieHistory: async () => ({ ok: true, data: [] }),
      movies: async () => ({ ok: true, data: [] }),
      episodeHistory: async () => ({ ok: true, data: [] }),
      series: async () => ({ ok: true, data: [] }),
      episodes: async () => ({ ok: true, data: [] }),
      ...libraryOverrides
    },
    createMailerImpl: () => ({
      verify: async () => true,
      send: sendImpl || (async (message) => { sent.push(message); }),
      close() {}
    }),
    nowImpl: () => SUNDAY_0905,
    env: {}
  });

  return { service, sent, state: () => currentState, inputs };
}

test("a send goes to chosen viewers, skips those with nothing new, and moves only their watermark", async () => {
  const { service, sent, state } = stubService();
  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);

  assert.equal(job.status, "succeeded", JSON.stringify(job.error));
  // Sam has a half-watched movie; Jo has nothing; Riley was never chosen.
  assert.deepEqual(sent.map((message) => message.to), ["sam@example.com"]);
  assert.equal(sent[0].subject, "Sam, pick up where you left off");
  assert.match(sent[0].unsubscribeUrl, /u=11&t=/);
  assert.equal(state().users["11"].lastSentAt, new Date(SUNDAY_0905).toISOString());
  assert.equal(state().users["12"].lastResult.outcome, "skipped");
  assert.equal(state().users["12"].lastSentAt, null);
  assert.equal(state().users["13"], undefined);
});

test("an unsubscribed viewer is left out, and a bad link changes nothing", async () => {
  const { service, sent, state } = stubService();

  assert.equal((await service.unsubscribe("11", "forged")).ok, false);
  assert.equal(state().users["11"], undefined);

  const token = signViewerToken("s".repeat(64), "unsubscribe", "11");
  assert.equal((await service.unsubscribe("11", token)).ok, true);

  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);
  assert.deepEqual(sent, []);

  await service.resubscribe("11");
  assert.equal(state().users["11"].unsubscribedAt, undefined);
});

test("a viewer who unsubscribes while a send is running is not sent to", async () => {
  let service;
  const sent = [];
  ({ service } = stubService({
    configOverrides: { skipEmpty: false },
    sendImpl: async (message) => {
      sent.push(message.to);
      await service.unsubscribe("12", signViewerToken("s".repeat(64), "unsubscribe", "12"));
    }
  }));

  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);

  assert.equal(job.status, "succeeded", JSON.stringify(job.error));
  assert.deepEqual(sent, ["sam@example.com"]);
});

test("new movies are kept for the next email when Radarr fails on this one", async () => {
  const { service, state } = stubService({
    libraryOverrides: { movieHistory: async () => ({ ok: false, error: "Radarr did not answer." }) }
  });
  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);

  const sam = state().users["11"];
  assert.equal(sam.lastSentAt, new Date(SUNDAY_0905).toISOString());
  assert.equal(sam.moviesSentAt, null, "the movie watermark must not move past arrivals that were never shown");

  const ok = stubService({ state: { users: { 11: { lastSentAt: "2026-11-22T15:05:00.000Z", moviesSentAt: "2026-11-15T15:05:00.000Z" } } } });
  const windows = ok.service.viewerWindows(ok.state().users["11"], config({}), SUNDAY_0905);
  assert.equal(windows.moviesSince, Date.parse("2026-11-15T15:05:00.000Z"));
  assert.equal(windows.showsSince, Date.parse("2026-11-22T15:05:00.000Z"));
  assert.equal(ok.service.oldestSince([{ id: "11" }], config({}), ok.state(), SUNDAY_0905), Date.parse("2026-11-15T15:05:00.000Z"));
});

test("a send fails out loud when Tautulli cannot list the viewers", async () => {
  const { service, sent } = stubService();
  const users = service.tautulli.users;
  let calls = 0;
  service.tautulli.users = async (...args) => (calls++ === 0 ? { ok: false, error: "Tautulli timed out." } : users(...args));

  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);

  assert.equal(job.status, "failed");
  assert.match(JSON.stringify(job.error), /did not list the viewers/);
  assert.deepEqual(sent, []);
});

test("settings still load when the last newsletter job is gone", async () => {
  const { service } = stubService({ state: { users: {}, lastJobId: "job-from-before-a-restart" } });
  const described = await service.describe();
  assert.equal(described.ok ?? true, true);
});

test("one failed delivery is recorded without stopping the others", async () => {
  const { service, state } = stubService({
    configOverrides: { skipEmpty: false },
    sendImpl: async (message) => {
      if (message.to === "sam@example.com") {
        throw Object.assign(new Error("550 no such user"), { code: "EENVELOPE" });
      }
    }
  });
  const job = service.startSend({ trigger: "manual" });
  await service.jobs.settled(job.id);

  assert.equal(state().users["11"].lastResult.outcome, "failed");
  assert.equal(state().users["11"].lastResult.reason, "The mail server refused the sender or the recipient address.");
  assert.equal(state().users["12"].lastResult.outcome, "sent");
});

test("without Tautulli the newsletter says what it needs", async () => {
  const { service } = stubService({ tautulliMissing: true });
  await assert.rejects(() => service.listViewers(), /needs Tautulli/);
});

test("the schedule claims its window and starts one send", async () => {
  const { service } = stubService();
  const first = await service.runTick({ now: SUNDAY_0905 });
  const second = await service.runTick({ now: SUNDAY_0905 + 60_000 });

  assert.equal(first.ran, true);
  assert.equal(second.ran, false);
  await service.jobs.settled(first.jobId);
});

/* -------------------------------------------------------------------- http */

test("the unsubscribe page is open without a password, and only acts on a POST with a good link", async () => {
  const { createHttpApp } = await import("../src/create-http-app.js");
  const calls = [];
  const keelarrApp = {
    checkNewsletterUnsubscribe: async (id, token) => id === "11" && token === "good",
    unsubscribeNewsletterViewer: async (id, token) => {
      calls.push([id, token]);
      return id === "11" && token === "good" ? { ok: true, server: "Goble <Plex>" } : { ok: false };
    },
    describeNewsletter: async () => ({ ok: true })
  };
  const app = createHttpApp({
    publicDir: new URL("../public", import.meta.url).pathname,
    keelarrApp,
    readAuthImpl: async () => ({ hash: "x", salt: "y", secret: "z" })
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const bad = await fetch(`${base}/newsletter/unsubscribe?u=11&t=bad`);
    assert.equal(bad.status, 404);

    const page = await fetch(`${base}/newsletter/unsubscribe?u=11&t=good`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(await page.text(), /<form method="post"/);
    assert.deepEqual(calls, [], "showing the page must not unsubscribe");

    const done = await fetch(`${base}/newsletter/unsubscribe?u=11&t=good`, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Goble &lt;Plex&gt;/);
    assert.deepEqual(calls, [["11", "good"]]);

    // Everything else about the newsletter stays behind the password.
    assert.equal((await fetch(`${base}/api/newsletter`)).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("titles in any script get distinct keys, and accents fold", () => {
  assert.notEqual(titleKey("千と千尋の神隠し"), titleKey("君の名は。"));
  assert.notEqual(titleKey("Тьма"), "");
  assert.equal(titleKey("Amélie", 2001), titleKey("Amelie", 2001));
  assert.notEqual(titleKey("!!!"), titleKey("???"));
});

test("security None never upgrades to STARTTLS", () => {
  const options = [];
  const make = (security) => createMailer({ smtpHost: "relay", smtpPort: 25, smtpSecurity: security, fromAddress: "a@b.c" }, "", { createTransportImpl: (o) => { options.push(o); return {}; } });
  make("none");
  make("starttls");
  assert.equal(options[0].ignoreTLS, true);
  assert.equal(options[1].ignoreTLS, false);
  assert.equal(options[1].requireTLS, true);
});
