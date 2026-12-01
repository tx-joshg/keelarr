import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createHttpApp } from "../src/create-http-app.js";
import { DemoKeelarrAppService } from "../src/lib/demo-service.js";
import { CalendarService, upcomingNewsletterSends } from "../src/lib/app-services/calendar-service.js";
import { NewsletterService } from "../src/lib/app-services/newsletter-service.js";
import { normalizeCalendarConfig } from "../src/lib/calendar/config.js";
import {
  dayKeyIn,
  episodeStatus,
  foldLeaving,
  foldSeasonDrops,
  indexRequesters,
  keelarrScheduleEvents,
  leavingItemEvent,
  normalizeLidarrCalendar,
  normalizeMaintainerrCalendar,
  normalizeRadarrCalendar,
  normalizeSonarrCalendar,
  requestersFor,
  sortEvents
} from "../src/lib/calendar/events.js";
import { renderIcs } from "../src/lib/calendar/ics.js";
import { feedTokenMatches } from "../src/lib/calendar/store.js";
import { buildComingUp } from "../src/lib/newsletter/compose.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "..", "public");
const DAY = 24 * 60 * 60 * 1000;
// Mon 2026-11-30 18:00 in Chicago.
const NOW = Date.parse("2026-12-01T00:00:00Z");
const TZ = "America/Chicago";

function episode(overrides = {}) {
  return {
    id: 1,
    seriesId: 7,
    seasonNumber: 2,
    episodeNumber: 5,
    title: "The Bell",
    airDateUtc: "2026-12-02T02:00:00Z",
    runtime: 45,
    hasFile: false,
    monitored: true,
    series: { id: 7, title: "Harbor Lights", titleSlug: "harbor-lights", tvdbId: 11, tmdbId: 22, network: "Northwind", images: [{ coverType: "poster", remoteUrl: "https://image.tmdb.org/t/p/original/a.jpg" }] },
    ...overrides
  };
}

/* ------------------------------------------------------------------ Sonarr */

test("an episode is shown on its air day in the controller's zone, not UTC's", () => {
  const [event] = normalizeSonarrCalendar([episode()], { now: NOW, tz: TZ });

  // 02:00 UTC on the 2nd is 8 PM on the 1st in Chicago.
  assert.equal(event.day, "2026-12-01");
  assert.equal(event.title, "Harbor Lights");
  assert.equal(event.subtitle, "S2 E5 · The Bell");
  assert.equal(event.link.path, "/series/harbor-lights");
  assert.deepEqual(event.episodeIds, [1]);
  assert.match(event.poster, /w342/);
});

test("an episode's status follows its file and the clock", () => {
  const air = Date.parse("2026-12-02T02:00:00Z");
  const base = episode();

  assert.equal(episodeStatus({ ...base, hasFile: true }, air - DAY), "downloaded");
  assert.equal(episodeStatus(base, air - 1), "upcoming");
  assert.equal(episodeStatus(base, air + 10 * 60_000), "airing");
  // Just ended: still importing, not missing.
  assert.equal(episodeStatus(base, air + 50 * 60_000), "aired");
  assert.equal(episodeStatus(base, air + 3 * 60 * 60_000), "missing");
  assert.equal(episodeStatus({ ...base, monitored: false }, air + 3 * 60 * 60_000), "aired");
});

test("premieres and finales are marked", () => {
  const [premiere, finale] = normalizeSonarrCalendar([
    episode({ id: 2, seasonNumber: 1, episodeNumber: 1 }),
    episode({ id: 3, finaleType: "season" })
  ], { now: NOW, tz: TZ });

  assert.equal(premiere.note, "Series premiere");
  assert.ok(premiere.tags.includes("series-premiere"));
  assert.equal(finale.note, "Season finale");
});

test("events outside the asked-for days are left out", () => {
  const events = normalizeSonarrCalendar([episode(), episode({ id: 9, airDateUtc: "2026-12-20T02:00:00Z" })], { now: NOW, tz: TZ, range: { start: "2026-11-29", end: "2026-12-05" } });
  assert.deepEqual(events.map((event) => event.episodeIds[0]), [1]);
});

test("a season dropped in one day becomes one event, and two episodes stay two", () => {
  const drop = [1, 2, 3, 4].map((number) => episode({ id: 100 + number, episodeNumber: number, hasFile: number < 3 }));
  const pair = [1, 2].map((number) => episode({ id: 200 + number, seriesId: 8, episodeNumber: number, series: { id: 8, title: "Other" } }));
  const folded = foldSeasonDrops(normalizeSonarrCalendar([...drop, ...pair], { now: NOW, tz: TZ }));

  assert.equal(folded.length, 3);
  const one = folded.find((event) => event.folded);
  assert.equal(one.folded, 4);
  assert.deepEqual(one.episodeIds, [101, 102, 103, 104]);
  assert.equal(one.subtitle, "4 episodes · S2 E1 to S2 E4");
  // Some downloaded, some not yet aired: upcoming overall.
  assert.equal(one.status, "upcoming");
});

/* ------------------------------------------------------------------ Radarr */

test("a movie gives one event per release type that is turned on", () => {
  const movie = { id: 5, title: "Northbound", year: 2026, titleSlug: "northbound-2026", tmdbId: 55, inCinemas: "2026-11-20T00:00:00Z", digitalRelease: "2026-12-03T00:00:00Z", physicalRelease: "2026-12-20T00:00:00Z", hasFile: false, monitored: true };
  const events = normalizeRadarrCalendar([movie], { now: NOW, tz: TZ });

  assert.deepEqual(events.map((event) => event.tags[0]), ["digital", "physical"]);
  assert.equal(events[0].day, "2026-12-03");
  assert.equal(events[0].allDay, true);
  assert.equal(events[0].subtitle, "Digital release · 2026");

  const withCinema = normalizeRadarrCalendar([movie], { now: NOW, tz: TZ, releases: { cinema: true, digital: false, physical: false } });
  assert.deepEqual(withCinema.map((event) => event.tags[0]), ["cinema"]);
  // Out in cinemas without a file is not "missing": nobody can have it yet.
  assert.equal(withCinema[0].status, "upcoming");
});

test("a digital and a physical release on the same day are one event", () => {
  const movie = { id: 7, title: "The Odyssey", year: 2026, digitalRelease: "2026-11-17T00:00:00Z", physicalRelease: "2026-11-17T00:00:00Z", hasFile: true, monitored: true };
  const events = normalizeRadarrCalendar([movie], { now: NOW, tz: TZ });

  assert.equal(events.length, 1);
  assert.equal(events[0].id, "radarr:movie:7:digital+physical");
  assert.deepEqual(events[0].tags, ["digital", "physical"]);
  assert.equal(events[0].subtitle, "Digital and physical release · 2026");
  assert.equal(events[0].status, "downloaded");
});

test("a released movie without a file is missing, one with a file is downloaded", () => {
  const released = { id: 6, title: "Bright Hollow", digitalRelease: "2026-11-28T00:00:00Z", hasFile: false, monitored: true };
  assert.equal(normalizeRadarrCalendar([released], { now: NOW, tz: TZ })[0].status, "missing");
  assert.equal(normalizeRadarrCalendar([{ ...released, hasFile: true }], { now: NOW, tz: TZ })[0].status, "downloaded");
});

/* ------------------------------------------------------------------ Lidarr */

test("an album is downloaded only when every track is there", () => {
  const album = { id: 3, title: "Low Tide", releaseDate: "2026-11-28T00:00:00Z", monitored: true, statistics: { trackFileCount: 4, trackCount: 11 }, artist: { artistName: "Marigold", foreignArtistId: "abc" } };
  const [partial] = normalizeLidarrCalendar([album], { now: NOW, tz: TZ });
  assert.equal(partial.status, "missing");
  assert.equal(partial.note, "4 of 11 tracks");
  assert.equal(partial.title, "Marigold");

  const [full] = normalizeLidarrCalendar([{ ...album, statistics: { trackFileCount: 11, trackCount: 11 } }], { now: NOW, tz: TZ });
  assert.equal(full.status, "downloaded");
});

/* ------------------------------------------------------------- Maintainerr */

test("Maintainerr removals land on their day, named from the library, with what Keep needs", () => {
  const events = normalizeMaintainerrCalendar({
    collections: [
      { id: 1, title: "Old movies", type: "movie", arrAction: 0, deleteAfterDays: 10 },
      { id: 2, title: "Unmonitor only", type: "movie", arrAction: 3, deleteAfterDays: 1 }
    ],
    mediaByCollection: new Map([
      [1, [{ mediaServerId: "500", tmdbId: 55, addDate: new Date(NOW - 7 * DAY).toISOString() }, { mediaServerId: "501", tmdbId: 999, addDate: new Date(NOW).toISOString() }]],
      [2, [{ mediaServerId: "502", tmdbId: 55, addDate: new Date(NOW).toISOString() }]]
    ]),
    movies: [{ id: 5, title: "Northbound", tmdbId: 55 }],
    now: NOW,
    tz: TZ
  });

  // The unknown title cannot be named, and unmonitor does not take files away.
  assert.equal(events.length, 1);
  assert.equal(events[0].title, "Northbound");
  assert.equal(events[0].status, "leaving");
  assert.equal(events[0].day, "2026-12-03");
  assert.deepEqual([events[0].ids.collectionId, events[0].ids.mediaServerId], [1, "500"]);
  assert.deepEqual(events[0].actions, ["keep"]);
});

test("a collection dropping many titles on one day folds into one entry that keeps each title", () => {
  const titles = ["Zodiac", "1917", "Alien", "Brick", "Heat", "Ran"];
  const events = normalizeMaintainerrCalendar({
    collections: [
      { id: 1, title: "Leaving Soon - Movies", type: "movie", arrAction: 0, deleteAfterDays: 10 },
      { id: 2, title: "Few", type: "movie", arrAction: 0, deleteAfterDays: 12 }
    ],
    mediaByCollection: new Map([
      [1, titles.map((title, index) => ({ mediaServerId: String(100 + index), tmdbId: 10 + index, addDate: new Date(NOW - 5 * DAY).toISOString() }))],
      [2, [{ mediaServerId: "900", tmdbId: 90, addDate: new Date(NOW - 5 * DAY).toISOString() }]]
    ]),
    movies: [...titles.map((title, index) => ({ id: index + 1, title, tmdbId: 10 + index })), { id: 50, title: "Lone", tmdbId: 90 }],
    now: NOW,
    tz: TZ
  });
  const folded = foldLeaving(events);

  assert.equal(folded.length, 2);
  const batch = folded.find((event) => event.folded);
  assert.equal(batch.id, `maintainerr:batch:1:${batch.day}`);
  assert.equal(batch.title, "Leaving Soon - Movies");
  assert.equal(batch.subtitle, "6 titles leaving");
  assert.equal(batch.foldedLabel, "6 titles");
  assert.deepEqual(batch.actions, []);
  assert.deepEqual(batch.ids, { collectionId: 1 });
  assert.deepEqual(batch.items.map((item) => item.title), ["1917", "Alien", "Brick", "Heat", "Ran", "Zodiac"]);
  assert.equal(batch.items[0].mediaServerId, "101");
  // A smaller group stays as it was.
  assert.equal(folded.find((event) => !event.folded).title, "Lone");

  const ics = renderIcs(folded, { tz: TZ, name: "Keelarr", now: NOW, host: "keelarr.test" });
  assert.match(ics, /SUMMARY:Leaving Soon - Movies: 6 titles leaving/);
  assert.match(ics, /1917\\, Alien/);
});

test("an overdue removal shows today, not in the past", () => {
  const [event] = normalizeMaintainerrCalendar({
    collections: [{ id: 1, title: "Old", type: "movie", arrAction: 0, deleteAfterDays: 1 }],
    mediaByCollection: new Map([[1, [{ mediaServerId: "5", tmdbId: 55, addDate: new Date(NOW - 30 * DAY).toISOString() }]]]),
    movies: [{ id: 5, title: "Northbound", tmdbId: 55 }],
    now: NOW,
    tz: TZ
  });
  assert.equal(event.day, "2026-11-30");
});

/* ----------------------------------------------------------------- Keelarr */

test("Keelarr's schedule shows nightly updates only when some app opted in, and each newsletter send", () => {
  const settings = {
    tz: TZ,
    autoUpdateEnabled: true,
    autoUpdateTime: "03:00",
    selectedServiceIds: ["radarr", "sonarr"],
    services: { radarr: { id: "radarr", name: "Radarr", autoUpdate: true }, sonarr: { id: "sonarr", name: "Sonarr", autoUpdate: false } }
  };
  const range = { start: "2026-11-29", end: "2026-12-12" };
  const events = keelarrScheduleEvents({ settings, newsletter: { enabled: true, recipientMode: "all" }, range, now: NOW, nextNewsletterAt: "2026-12-06T15:00:00Z", cadenceDays: 7 });
  const updates = events.filter((event) => event.kind === "update");
  const sends = events.filter((event) => event.kind === "newsletter");

  // From today on: none in the past.
  assert.equal(updates[0].day, "2026-11-30");
  assert.equal(updates[0].subtitle, "Radarr");
  assert.equal(updates[0].start, "2026-11-30T03:00:00");
  assert.deepEqual(sends.map((event) => event.day), ["2026-12-06"]);
  assert.equal(sends[0].start, "2026-12-06T09:00:00");

  const none = keelarrScheduleEvents({ settings: { ...settings, autoUpdateEnabled: false }, newsletter: { enabled: false }, range, now: NOW });
  assert.deepEqual(none, []);
});

/* -------------------------------------------------------------------- Seerr */

test("who requested a title is matched by TMDB or TVDB id", () => {
  const index = indexRequesters({ results: [
    { type: "movie", media: { tmdbId: 55 }, requestedBy: { displayName: "Sam" } },
    { type: "movie", media: { tmdbId: 55 }, requestedBy: { plexUsername: "riley" } },
    { type: "tv", media: { tvdbId: 11 }, requestedBy: { displayName: "Sam" } }
  ] });

  assert.deepEqual(requestersFor({ kind: "movie", ids: { tmdbId: 55 } }, index), ["Sam", "riley"]);
  assert.deepEqual(requestersFor({ kind: "episode", ids: { tvdbId: 11, tmdbId: 22 } }, index), ["Sam"]);
  assert.deepEqual(requestersFor({ kind: "episode", ids: { tvdbId: 12 } }, index), []);
});

/* --------------------------------------------------------------- ordering */

test("all-day events come before timed ones, and Keelarr's own last", () => {
  const sorted = sortEvents([
    { day: "2026-12-01", source: "keelarr", allDay: false, start: "2026-12-01T03:00:00", title: "App updates" },
    { day: "2026-12-01", source: "sonarr", allDay: false, start: "2026-12-02T02:00:00Z", title: "B" },
    { day: "2026-12-01", source: "radarr", allDay: true, start: "2026-12-01T00:00:00.000Z", title: "A" }
  ]);
  assert.deepEqual(sorted.map((event) => event.title), ["A", "B", "App updates"]);
});

/* -------------------------------------------------------------------- feed */

test("the feed is valid iCalendar: escaped text, folded lines, all-day dates", () => {
  const body = renderIcs([
    { id: "radarr:movie:5:digital", source: "radarr", kind: "movie", title: "Northbound; the movie, part 1", subtitle: "Digital release · 2026", allDay: true, day: "2026-12-03", status: "upcoming" },
    { id: "sonarr:episode:1", source: "sonarr", kind: "episode", title: "Harbor Lights", subtitle: "S2 E5 · The Bell", allDay: false, start: "2026-12-02T02:00:00.000Z", runtime: 45, status: "upcoming", requestedBy: ["Sam"], note: "x".repeat(200) }
  ], { tz: TZ, now: NOW });

  assert.ok(body.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(body.endsWith("END:VCALENDAR\r\n"));
  assert.match(body, /SUMMARY:Northbound\\; the movie\\, part 1 \(digital release\)/);
  assert.match(body, /DTSTART;VALUE=DATE:20261203\r\nDTEND;VALUE=DATE:20261204/);
  assert.match(body, /DTSTART:20261202T020000Z\r\nDTEND:20261202T024500Z/);
  assert.match(body, /Requested by Sam/);
  for (const line of body.split("\r\n")) {
    assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
  }
});

test("a feed token is compared whole", () => {
  assert.equal(feedTokenMatches("a".repeat(32), "a".repeat(32)), true);
  assert.equal(feedTokenMatches("a".repeat(32), "a".repeat(31)), false);
  assert.equal(feedTokenMatches("a".repeat(32), ""), false);
  assert.equal(feedTokenMatches(undefined, "x"), false);
});

/* ------------------------------------------------------------------ config */

test("calendar settings default to cinema dates off and the feed off, and reject junk", () => {
  const config = normalizeCalendarConfig({ sources: { lidarr: false }, radarrReleases: { cinema: "yes" }, defaultView: "year", weekStart: 5, feedFutureDays: 9999 });

  assert.equal(config.sources.lidarr, false);
  assert.equal(config.sources.sonarr, true);
  assert.deepEqual(config.radarrReleases, { cinema: false, digital: true, physical: true });
  assert.equal(config.defaultView, "month");
  assert.equal(config.weekStart, 0);
  assert.equal(config.feedEnabled, false);
  assert.equal(config.feedFutureDays, 60);
});

/* ----------------------------------------------------------------- service */

function stubService(overrides = {}) {
  const activity = [];
  const calls = [];
  let config = normalizeCalendarConfig({ feedEnabled: true });
  const settings = {
    tz: TZ,
    selectedServiceIds: ["sonarr", "radarr", "maintainerr", "seerr"],
    services: {
      sonarr: { id: "sonarr", name: "Sonarr" },
      radarr: { id: "radarr", name: "Radarr" },
      maintainerr: { id: "maintainerr", name: "Maintainerr" },
      seerr: { id: "seerr", name: "Seerr" }
    }
  };
  const service = new CalendarService({
    loadSettingsImpl: async () => settings,
    appendActivityImpl: async (entry) => activity.push(entry),
    readConfigImpl: async () => config,
    writeConfigImpl: async (next) => (config = normalizeCalendarConfig(next)),
    readSecretsImpl: async () => ({ feedToken: "t".repeat(32) }),
    writeSecretsImpl: async (next) => next,
    readNewsletterConfigImpl: async () => ({ enabled: false, cadence: "weekly" }),
    readNewsletterStateImpl: async () => ({}),
    calendarApiImpl: {
      sonarr: async (...args) => (calls.push(["sonarr", ...args]), { ok: true, data: [episode()] }),
      radarr: async () => ({ ok: false, error: "No answer within 20s." })
    },
    searchApiImpl: { sonarr: async (_base, _key, ids) => (calls.push(["search", ids]), { ok: true, data: {} }) },
    seerrApiImpl: { requests: async () => ({ ok: true, data: { results: [{ type: "tv", media: { tvdbId: 11 }, requestedBy: { displayName: "Sam" } }] } }) },
    maintainerrApiImpl: { collections: async () => ({ ok: true, data: [] }), media: async () => ({ ok: true, data: [] }) },
    maintainerrActionApiImpl: { keep: async (_base, body) => (calls.push(["keep", body]), overrides.keepResult || { ok: true, data: { code: 1 } }) },
    libraryApiImpl: { movies: async () => ({ ok: true, data: [] }), series: async () => ({ ok: true, data: [] }) },
    nowImpl: () => NOW
  });
  service.connect = async (_settings, ids) => ({
    apps: Object.fromEntries(ids.filter((id) => settings.selectedServiceIds.includes(id)).map((id) => [id, { baseUrl: `http://${id}`, key: "k" }])),
    problems: {}
  });
  return { service, activity, calls, setConfig: (next) => (config = normalizeCalendarConfig(next)) };
}

test("one app failing costs only its own events, and says which", async () => {
  const { service } = stubService();
  const result = await service.describe({ start: "2026-11-29", end: "2026-12-05" });

  assert.equal(result.events.filter((event) => event.source === "sonarr").length, 1);
  assert.equal(result.events[0].requestedBy[0], "Sam");
  const radarr = result.sources.find((source) => source.id === "radarr");
  assert.equal(radarr.ok, false);
  assert.match(radarr.error, /Radarr: No answer/);
  assert.equal(result.feed.path, `/calendar/feed/${"t".repeat(32)}.ics`);
});

test("answers are cached for five minutes, and a refresh reads again", async () => {
  const { service, calls } = stubService();
  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(calls.filter((call) => call[0] === "sonarr").length, 1);

  await service.describe({ start: "2026-11-29", end: "2026-12-05", force: true });
  assert.equal(calls.filter((call) => call[0] === "sonarr").length, 2);
});

test("warming fills the month grid, this week and the agenda the page opens on", async () => {
  const { service, calls } = stubService();
  const ranges = await service.warm();
  assert.equal(ranges.length, 3);
  const reads = calls.filter((call) => call[0] === "sonarr").length;
  assert.equal(reads, 3);

  for (const range of ranges) {
    const result = await service.describe(range);
    assert.equal(result.stale, undefined);
  }
  assert.equal(calls.filter((call) => call[0] === "sonarr").length, reads, "the page's first loads come from the cache");
  assert.equal(ranges[0].start <= ranges[2].start, true);
});

test("a range is capped, and a bad one falls back to around today", async () => {
  const { service } = stubService();
  assert.deepEqual(service.normalizeRange("2026-01-01", "2027-12-31", TZ), { start: "2026-01-01", end: "2026-05-01" });
  assert.deepEqual(service.normalizeRange("nope", "", TZ), { start: "2026-11-23", end: "2027-01-03" });
});

test("the feed answers only while it is on, and only to its own token", async () => {
  const { service, setConfig } = stubService();
  assert.match(await service.feed("t".repeat(32)), /BEGIN:VCALENDAR/);
  assert.equal(await service.feed("u".repeat(32)), null);

  setConfig({ feedEnabled: false });
  assert.equal(await service.feed("t".repeat(32)), null);
});

test("Search now passes only whole positive ids to the right app, and logs it", async () => {
  const { service, calls, activity } = stubService();
  const result = await service.runAction({ action: "search", source: "sonarr", episodeIds: [5, "6", -1, 2.5, "x"], label: "Harbor Lights S2 E5" });

  assert.equal(result.ok, true);
  assert.deepEqual(calls.find((call) => call[0] === "search")[1], [5, 6]);
  assert.match(activity[0].message, /Asked Sonarr to search for Harbor Lights S2 E5/);

  await assert.rejects(service.runAction({ action: "search", source: "sonarr", episodeIds: [] }), /Nothing to search for/);
  await assert.rejects(service.runAction({ action: "search", source: "prowlarr", episodeIds: [1] }), /Nothing to search for/);
  await assert.rejects(service.runAction({ action: "delete" }), /Unknown calendar action/);
});

test("Keep sends Maintainerr a scoped exclusion, and reports its refusal", async () => {
  const { service, calls } = stubService();
  await service.runAction({ action: "keep", collectionId: 4, mediaServerId: "500", label: "Northbound" });
  assert.deepEqual(calls.find((call) => call[0] === "keep")[1], { collectionId: 4, mediaServerId: "500" });

  await assert.rejects(service.runAction({ action: "keep", collectionId: 4, mediaServerId: "../x" }), /cannot be kept/);

  const refused = stubService({ keepResult: { ok: true, data: { code: 0, message: "Failed - no rule group" } } }).service;
  await assert.rejects(refused.runAction({ action: "keep", collectionId: 4, mediaServerId: "500" }), /no rule group/);
});

/* ------------------------------------------------------------- newsletter */

test("Coming up lists a viewer's own shows and requests, and nobody else's", () => {
  const upcoming = [
    { kind: "episode", title: "Harbor Lights", subtitle: "S2 E5 · The Bell", start: "2026-12-02T02:00:00Z", day: "2026-12-01", ids: { tvdbId: 11 }, note: "Season finale" },
    { kind: "episode", title: "Harbor Lights", subtitle: "S2 E6", start: "2026-12-09T02:00:00Z", day: "2026-12-08", ids: { tvdbId: 11 } },
    { kind: "episode", title: "Copper Coast", subtitle: "S1 E2", start: "2026-12-03T02:00:00Z", day: "2026-12-02", ids: { tvdbId: 33 } },
    { kind: "movie", title: "Glass Orchard", subtitle: "Digital release · 2026", start: "2026-12-04T00:00:00.000Z", allDay: true, day: "2026-12-04", ids: { tmdbId: 55 } },
    { kind: "movie", title: "Someone Else's", subtitle: "Digital release · 2026", start: "2026-12-04T00:00:00.000Z", allDay: true, day: "2026-12-04", ids: { tmdbId: 66 } }
  ];
  const section = buildComingUp({
    upcoming,
    requests: new Set(["movie:55"]),
    watched: new Map([["harborlights", 3]]),
    now: NOW,
    tz: TZ,
    limit: 8
  });

  assert.deepEqual(section.items.map((item) => item.title), ["Harbor Lights", "Glass Orchard"]);
  assert.equal(section.items[0].caption, "Tue, Dec 1 · S2 E5");
  assert.equal(section.items[0].badge, "Season finale");
  assert.equal(section.items[1].badge, "You asked");
  assert.equal(buildComingUp({ upcoming, requests: null, watched: new Map(), now: NOW, tz: TZ, limit: 8 }), null);
});

/* -------------------------------------------------------------------- HTTP */

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return quietLogger; } };

test("the demo serves the calendar, and the feed is closed until it is turned on", async () => {
  const demo = new DemoKeelarrAppService();
  const app = createHttpApp({ publicDir, keelarrApp: demo, logger: quietLogger, requireAuth: false });
  const server = await startServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const calendar = await (await fetch(`${base}/api/calendar`)).json();
    assert.equal(calendar.ok, true);
    assert.ok(calendar.events.some((event) => event.source === "sonarr"));
    assert.ok(calendar.events.some((event) => event.source === "maintainerr"));
    assert.equal(calendar.feed.path, null);

    const saved = await (await fetch(`${base}/api/calendar`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ config: { feedEnabled: true } }) })).json();
    const feed = await fetch(`${base}${saved.feed.path}`);
    assert.equal(feed.status, 200);
    assert.match(feed.headers.get("content-type"), /text\/calendar/);
    assert.match(await feed.text(), /BEGIN:VEVENT/);

    const rotated = await (await fetch(`${base}/api/calendar/feed/rotate`, { method: "POST" })).json();
    assert.notEqual(rotated.feed.path, saved.feed.path);
    assert.equal((await fetch(`${base}${saved.feed.path}`)).status, 404);
    assert.equal((await fetch(`${base}/calendar/feed/short.ics`)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("with a password set, the calendar API is behind it but the feed is not", async () => {
  const demo = new DemoKeelarrAppService();
  const app = createHttpApp({ publicDir, keelarrApp: demo, logger: quietLogger, requireAuth: true, readAuthImpl: async () => ({ hash: "x", secret: "y" }) });
  const server = await startServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    assert.equal((await fetch(`${base}/api/calendar`)).status, 401);
    assert.equal((await fetch(`${base}/api/calendar/actions`, { method: "POST" })).status, 401);
    // Off by default: a 404, not a sign-in page.
    assert.equal((await fetch(`${base}/calendar/feed/${"a".repeat(32)}.ics`)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* ------------------------------------------------------- review follow-ups */

test("monthly newsletter sends land on the first chosen weekday, not every 28 days", () => {
  const newsletter = { enabled: true, cadence: "monthly", day: 0, time: "09:00", recipientMode: "all" };
  const sends = upcomingNewsletterSends({ now: NOW, newsletter, tz: TZ, state: {}, end: "2027-02-28" });
  assert.deepEqual(sends.map((at) => dayKeyIn(TZ, Date.parse(at))), ["2026-12-06", "2027-01-03", "2027-02-07"]);

  const events = keelarrScheduleEvents({ settings: { tz: TZ }, newsletter, range: { start: "2026-11-30", end: "2027-01-31" }, now: NOW, newsletterAts: sends });
  assert.deepEqual(events.map((event) => event.day), ["2026-12-06", "2027-01-03"]);

  // A weekly newsletter over the longest feed horizon is not cut short.
  const weekly = upcomingNewsletterSends({ now: NOW, newsletter: { ...newsletter, cadence: "weekly" }, tz: TZ, state: {}, end: "2027-11-30" });
  assert.equal(weekly.length, 52);
});

test("a folded Maintainerr day keeps who asked for each title and which ones are partial", () => {
  const shows = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"];
  const events = normalizeMaintainerrCalendar({
    collections: [{ id: 3, title: "Stale Seasons - TV", type: "season", arrAction: 0, deleteAfterDays: 10 }],
    mediaByCollection: new Map([[3, shows.map((_title, index) => ({ mediaServerId: String(300 + index), tvdbId: 70 + index, addDate: new Date(NOW - 5 * DAY).toISOString() }))]]),
    series: shows.map((title, index) => ({ id: index + 1, title, tvdbId: 70 + index })),
    now: NOW,
    tz: TZ
  });
  const [batch] = foldLeaving(events);
  assert.equal(batch.folded, 5);
  assert.equal(batch.note, "Some episodes of each");
  assert.equal(batch.items[0].note, "Some episodes");

  const index = indexRequesters({ results: [{ type: "tv", media: { tvdbId: 72 }, requestedBy: { displayName: "Riley" } }] });
  assert.deepEqual(requestersFor(batch, index), ["Riley"]);
  const charlie = batch.items.find((item) => item.title === "Charlie");
  assert.deepEqual(requestersFor(leavingItemEvent(charlie), index), ["Riley"]);
});

test("Coming up counts days in the controller's time zone", async () => {
  // 6 PM in Chicago on Nov 30; an episode at 8 PM local is already Dec 1 in UTC.
  const airing = episode({ id: 77, airDateUtc: "2026-12-01T02:00:00Z", hasFile: false });
  const context = { calendar: { sonarr: async () => ({ ok: true, data: [airing] }), radarr: async () => ({ ok: true, data: [] }) } };
  const warnings = [];
  const events = await NewsletterService.prototype.gatherUpcoming.call(context, { sonarr: { baseUrl: "x", key: "k" }, radarr: { baseUrl: "y", key: "k" } }, { now: NOW, tz: TZ, warnings });
  assert.deepEqual(events.map((event) => event.day), ["2026-11-30"]);
  assert.deepEqual(warnings, []);
});

/* ------------------------------------------------------------------ speed */

test("an old answer comes back at once, marked stale, while a fresh one is read behind it", async () => {
  const { service, calls } = stubService();
  let clock = NOW;
  service.now = () => clock;
  const sonarrReads = () => calls.filter((call) => call[0] === "sonarr").length;

  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(sonarrReads(), 1);

  clock += 10 * 60 * 1000;
  const stale = await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(stale.stale, true);
  assert.equal(stale.events.length > 0, true);

  // The background read lands; the next answer is fresh and was not read twice.
  await Promise.all([...service.refreshing.values()]);
  assert.equal(sonarrReads(), 2);
  const fresh = await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(fresh.stale, undefined);
  assert.equal(sonarrReads(), 2);

  // Very old answers are not served; the page waits for a real one.
  clock += 7 * 60 * 60 * 1000;
  const late = await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(late.stale, undefined);
  assert.equal(sonarrReads(), 3);
});

test("Maintainerr is read once for every month, its collections at once, and again after a Keep", async () => {
  const { service } = stubService();
  const reads = { collections: 0, media: [] };
  let inFlight = 0;
  let maxInFlight = 0;
  service.maintainerr = {
    collections: async () => (reads.collections += 1, { ok: true, data: [
      { id: 1, title: "A", type: "movie", arrAction: 0, deleteAfterDays: 10 },
      { id: 2, title: "B", type: "movie", arrAction: 0, deleteAfterDays: 10 }
    ] }),
    media: async (_base, id) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      reads.media.push(id);
      return { ok: true, data: [] };
    }
  };

  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  await service.describe({ start: "2026-12-06", end: "2026-12-12" });
  await service.feed("t".repeat(32));
  assert.equal(reads.collections, 1);
  assert.deepEqual(reads.media.sort(), [1, 2]);
  assert.equal(maxInFlight, 2);

  await service.runAction({ action: "keep", collectionId: 1, mediaServerId: "500", label: "X" });
  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(reads.collections, 2);
});

test("a Refresh reads Maintainerr again, and a read begun before a Keep does not refill the cache", async () => {
  const { service } = stubService();
  let reads = 0;
  let release = null;
  service.maintainerr = {
    collections: async () => {
      reads += 1;
      if (reads === 3) await new Promise((resolve) => (release = resolve));
      return { ok: true, data: [] };
    },
    media: async () => ({ ok: true, data: [] })
  };

  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  await service.describe({ start: "2026-11-29", end: "2026-12-05", force: true });
  assert.equal(reads, 2);

  // A third read is under way when a Keep lands.
  const pending = service.readLeaving({ maintainerr: { baseUrl: "http://maintainerr" } }, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  service.clearCache();
  release();
  await pending;
  assert.equal(service.leavingCache, null);
});

test("a library no removal collection needs is not asked", async () => {
  const { service } = stubService();
  const asked = [];
  service.library = { movies: async () => (asked.push("movies"), { ok: true, data: [] }), series: async () => (asked.push("series"), { ok: true, data: [] }) };
  service.maintainerr = {
    collections: async () => ({ ok: true, data: [{ id: 1, title: "A", type: "movie", arrAction: 0, deleteAfterDays: 10 }] }),
    media: async () => ({ ok: true, data: [] })
  };
  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.deepEqual(asked, ["movies"]);
});

test("a slow older read does not overwrite a newer one, or refill the cache after a Keep", async () => {
  const { service } = stubService();
  const range = { start: "2026-11-29", end: "2026-12-05" };
  let hold = null;
  let first = true;
  service.calendar.sonarr = async () => {
    if (first) {
      first = false;
      await new Promise((resolve) => (hold = resolve));
      return { ok: true, data: [] };
    }
    return { ok: true, data: [episode()] };
  };

  const config = await service.readConfig();
  const settings = await service.loadSettings();
  const slow = service.read("k", range, { config, settings });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.read("k", range, { config, settings, force: true });
  const newer = service.cache.get("k").result.events.length;
  hold();
  await slow;
  assert.equal(service.cache.get("k").result.events.length, newer);

  first = true;
  const beforeKeep = service.read("j", range, { config, settings });
  await new Promise((resolve) => setTimeout(resolve, 0));
  service.clearCache();
  hold();
  await beforeKeep;
  assert.equal(service.cache.has("j"), false);
});

test("a caller after a Keep does not join a read that began before it", async () => {
  const { service } = stubService();
  let hold = null;
  let reads = 0;
  service.calendar.sonarr = async () => {
    reads += 1;
    if (reads === 1) await new Promise((resolve) => (hold = resolve));
    return { ok: true, data: [] };
  };
  const first = service.describe({ start: "2026-11-29", end: "2026-12-05" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  service.clearCache();
  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  assert.equal(reads, 2);
  hold();
  await first;
});

test("where the apps are is remembered between ranges, and a Refresh looks again", async () => {
  const { service } = stubService();
  const inner = service.connect;
  let connects = 0;
  service.connect = async (...args) => (connects += 1, inner(...args));

  await service.describe({ start: "2026-11-29", end: "2026-12-05" });
  await service.describe({ start: "2026-12-06", end: "2026-12-12" });
  assert.equal(connects, 1);

  await service.describe({ start: "2026-12-06", end: "2026-12-12", force: true });
  assert.equal(connects, 2);
});

test("a change to how Keelarr reaches the apps is not answered from memory", async () => {
  const { service } = stubService();
  const inner = service.connect;
  let connects = 0;
  service.connect = async (...args) => (connects += 1, inner(...args));
  const settings = await service.loadSettings();

  await service.connectCached(settings, ["sonarr"]);
  await service.connectCached(settings, ["sonarr"]);
  await service.connectCached({ ...settings, runtime: "kubernetes", kubeNamespace: "media" }, ["sonarr"]);
  assert.equal(connects, 2);
});
