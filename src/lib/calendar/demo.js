import { CalendarService } from "../app-services/calendar-service.js";
import { normalizeCalendarConfig } from "./config.js";
import { newFeedToken } from "./store.js";

/**
 * The calendar in demo mode: the real service and the real normalizers, fed
 * by made-up Sonarr, Radarr, Lidarr, Maintainerr and Seerr answers dated
 * around today. Titles are invented.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function dayAt(now, offset, hourUtc = 0, minute = 0) {
  const date = new Date(now);
  date.setUTCHours(hourUtc, minute, 0, 0);
  return date.getTime() + offset * DAY_MS;
}

function iso(epoch) {
  return new Date(epoch).toISOString();
}

function dateIso(now, offset) {
  return `${new Date(now + offset * DAY_MS).toISOString().slice(0, 10)}T00:00:00Z`;
}

const SHOWS = [
  { id: 1, title: "Harbor Lights", titleSlug: "harbor-lights", network: "Northwind", runtime: 50, tvdbId: 900001, tmdbId: 800001, hour: 2, weekday: 0, season: 2, first: 4, overview: "A lighthouse keeper's family keeps the town's secrets, and the town keeps theirs." },
  { id: 2, title: "The Long Field", titleSlug: "the-long-field", network: "Meridian", runtime: 45, tvdbId: 900002, tmdbId: 800002, hour: 3, weekday: 1, season: 1, first: 2, overview: "Three farming families, one drought, and a county election." },
  { id: 3, title: "Copper Coast", titleSlug: "copper-coast", network: "Signal+", runtime: 55, tvdbId: 900003, tmdbId: 800003, hour: 4, weekday: 2, season: 1, first: 0, overview: "A mining town's new sheriff finds the old one's notebooks." },
  { id: 4, title: "Night Shift Diner", titleSlug: "night-shift-diner", network: "Ember", runtime: 30, tvdbId: 900004, tmdbId: 800004, hour: 3, weekday: 3, season: 4, first: 8, overview: "Regulars, cooks and one very tired manager, midnight to six." }
];

const OLD_MOVIES = ["Paper Moonrise", "The Last Ferry", "Copperhead Road", "Winter Orchard", "Small Hours", "Blue Quarry", "Hollow Pines", "The Ninth Lantern", "Salt and Iron", "A Quiet Harbor", "Ridgeline", "Glasswater"];

export function demoCalendarPayloads(now) {
  const episodes = [];
  let id = 1000;

  for (const show of SHOWS) {
    for (let week = -2; week <= 6; week += 1) {
      const number = show.first + week + 2;

      if (number < 1) continue;

      const offset = week * 7 + show.weekday;
      const air = dayAt(now, offset, show.hour);
      const isFinale = show.id === 4 && number === 10;
      episodes.push({
        id: id++,
        seriesId: show.id,
        seasonNumber: show.season,
        episodeNumber: number,
        title: `Chapter ${number}`,
        airDateUtc: iso(air),
        runtime: show.runtime,
        // One recent episode never arrived, so the missing state shows.
        hasFile: air < now - DAY_MS && !(show.id === 2 && week === -1),
        monitored: true,
        finaleType: isFinale ? "season" : null,
        overview: `${show.title}, episode ${number}.`,
        series: { ...show, images: [] }
      });
    }
  }

  // A season dropped all at once.
  for (let number = 1; number <= 8; number += 1) {
    episodes.push({
      id: id++,
      seriesId: 5,
      seasonNumber: 1,
      episodeNumber: number,
      title: `Part ${number}`,
      airDateUtc: iso(dayAt(now, 9, 8)),
      runtime: 40,
      hasFile: false,
      monitored: true,
      series: { id: 5, title: "Paper Kingdoms", titleSlug: "paper-kingdoms", network: "Atlas", runtime: 40, tvdbId: 900005, tmdbId: 800005, images: [], overview: "An eight-part story of a forger and the archive that catches her." }
    });
  }

  const movies = [
    { id: 11, title: "Northbound", titleSlug: "northbound-2026", year: 2026, tmdbId: 700011, studio: "Arcline", runtime: 118, digitalRelease: dateIso(now, -3), physicalRelease: dateIso(now, 18), inCinemas: dateIso(now, -60), hasFile: true, monitored: true, overview: "A night train, a lost passport and four hundred miles of snow." },
    { id: 12, title: "Glass Orchard", titleSlug: "glass-orchard-2026", year: 2026, tmdbId: 700012, studio: "Fernway", runtime: 104, digitalRelease: dateIso(now, 10), physicalRelease: dateIso(now, 38), inCinemas: dateIso(now, -35), hasFile: false, monitored: true, overview: "A glassblower inherits an orchard and a feud." },
    { id: 13, title: "The Quiet Engine", titleSlug: "the-quiet-engine-2025", year: 2025, tmdbId: 700013, studio: "Lowmark", runtime: 131, physicalRelease: dateIso(now, 4), digitalRelease: dateIso(now, -40), hasFile: true, monitored: true, overview: "The last engineer on a decommissioned dam refuses to leave." },
    { id: 14, title: "Lantern Season", titleSlug: "lantern-season-2026", year: 2026, tmdbId: 700014, studio: "Arcline", runtime: 97, digitalRelease: dateIso(now, 18), inCinemas: dateIso(now, 6), hasFile: false, monitored: true, overview: "Two sisters run their late father's lantern festival." },
    { id: 15, title: "Bright Hollow", titleSlug: "bright-hollow-2026", year: 2026, tmdbId: 700015, studio: "Fernway", runtime: 112, digitalRelease: dateIso(now, -1), hasFile: false, monitored: true, overview: "A town that moves one mile east every year." }
  ].map((movie) => ({ ...movie, images: [] }));

  const albums = [
    { id: 21, title: "Low Tide", albumType: "Album", releaseDate: dateIso(now, 3), monitored: true, statistics: { trackFileCount: 0, trackCount: 11 }, artist: { id: 31, artistName: "Marigold", foreignArtistId: "demo-marigold", images: [] }, images: [] },
    { id: 22, title: "Fieldnotes", albumType: "EP", releaseDate: dateIso(now, 11), monitored: true, statistics: { trackFileCount: 0, trackCount: 5 }, artist: { id: 32, artistName: "Pale Arcade", foreignArtistId: "demo-pale-arcade", images: [] }, images: [] },
    { id: 23, title: "Signals", albumType: "Album", releaseDate: dateIso(now, -2), monitored: true, statistics: { trackFileCount: 12, trackCount: 12 }, artist: { id: 33, artistName: "Tin Valley", foreignArtistId: "demo-tin-valley", images: [] }, images: [] }
  ];

  const series = [
    ...SHOWS.map((show) => ({ ...show, images: [] })),
    { id: 6, title: "Saltwater Saints", titleSlug: "saltwater-saints", tvdbId: 900006, tmdbId: 800006, images: [], overview: "A parish on an island the ferry stopped serving." },
    { id: 7, title: "Winter Ledger", titleSlug: "winter-ledger", tvdbId: 900007, tmdbId: 800007, images: [], overview: "An accountant audits a ski resort that does not want to be audited." }
  ];
  const library = [
    ...movies,
    { id: 16, title: "Grey Meridian", titleSlug: "grey-meridian-2019", year: 2019, tmdbId: 700016, images: [], overview: "A navigator's last crossing." },
    ...OLD_MOVIES.map((title, index) => ({ id: 60 + index, title, titleSlug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), year: 2008 + index, tmdbId: 700060 + index, images: [] }))
  ];

  const collections = [
    { id: 41, title: "Unwatched movies, 1 year", type: "movie", isActive: true, arrAction: 0, deleteAfterDays: 30 },
    { id: 42, title: "Ended shows nobody finished", type: "show", isActive: true, arrAction: 0, deleteAfterDays: 21 },
    { id: 43, title: "Leaving Soon - Movies", type: "movie", isActive: true, arrAction: 0, deleteAfterDays: 30 }
  ];
  const media = new Map([
    [41, [
      { id: 1, collectionId: 41, mediaServerId: "50116", tmdbId: 700016, addDate: iso(now - 24 * DAY_MS) },
      { id: 2, collectionId: 41, mediaServerId: "50113", tmdbId: 700013, addDate: iso(now - 9 * DAY_MS) }
    ]],
    [42, [
      { id: 3, collectionId: 42, mediaServerId: "60106", tvdbId: 900006, addDate: iso(now - 20 * DAY_MS) },
      { id: 4, collectionId: 42, mediaServerId: "60107", tvdbId: 900007, addDate: iso(now - 7 * DAY_MS) }
    ]],
    // A rule that caught a whole shelf at once: one day, many titles.
    [43, OLD_MOVIES.map((_title, index) => ({ id: 10 + index, collectionId: 43, mediaServerId: String(50160 + index), tmdbId: 700060 + index, addDate: iso(now - 18 * DAY_MS) }))]
  ]);

  const requests = {
    results: [
      { type: "tv", media: { tvdbId: 900004, tmdbId: 800004 }, requestedBy: { displayName: "Sam" } },
      { type: "tv", media: { tvdbId: 900005, tmdbId: 800005 }, requestedBy: { displayName: "Riley" } },
      { type: "movie", media: { tmdbId: 700012 }, requestedBy: { displayName: "Sam" } },
      { type: "movie", media: { tmdbId: 700015 }, requestedBy: { displayName: "Jordan" } },
      { type: "tv", media: { tvdbId: 900006 }, requestedBy: { displayName: "Jordan" } }
    ]
  };

  return { episodes, movies, albums, series, library, collections, media, requests };
}

function between(list, field, from, to) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  return list.filter((item) => {
    const at = Date.parse(item[field]);
    return Number.isFinite(at) && at >= start && at <= end;
  });
}

function anyBetween(list, fields, from, to) {
  return list.filter((item) => fields.some((field) => between([item], field, from, to).length));
}

/** A CalendarService whose apps are the made-up ones above. */
export function createDemoCalendarService({ loadSettings, appendActivity, nowImpl = () => Date.now() }) {
  let config = normalizeCalendarConfig({});
  let secrets = { feedToken: newFeedToken() };
  const ok = (data) => Promise.resolve({ ok: true, status: 200, data, error: null });
  const payloads = () => demoCalendarPayloads(nowImpl());

  const service = new CalendarService({
    loadSettingsImpl: loadSettings,
    appendActivityImpl: appendActivity,
    readConfigImpl: async () => config,
    writeConfigImpl: async (next) => {
      config = normalizeCalendarConfig(next);
      return config;
    },
    readSecretsImpl: async () => secrets,
    writeSecretsImpl: async (next) => {
      secrets = next;
      return secrets;
    },
    readNewsletterConfigImpl: async () => ({ enabled: true, cadence: "weekly", day: 0, time: "09:00", recipientMode: "chosen", recipients: ["1", "2", "3"] }),
    readNewsletterStateImpl: async () => ({ lastWindowKey: null, lastRunAt: null, users: {} }),
    calendarApiImpl: {
      sonarr: (_base, _key, { from, to }) => ok(between(payloads().episodes, "airDateUtc", from, to)),
      radarr: (_base, _key, { from, to }) => ok(anyBetween(payloads().movies, ["inCinemas", "digitalRelease", "physicalRelease"], from, to)),
      lidarr: (_base, _key, { from, to }) => ok(between(payloads().albums, "releaseDate", from, to))
    },
    searchApiImpl: {
      sonarr: () => ok({ id: 1, name: "EpisodeSearch" }),
      radarr: () => ok({ id: 2, name: "MoviesSearch" }),
      lidarr: () => ok({ id: 3, name: "AlbumSearch" })
    },
    libraryApiImpl: {
      movies: () => ok(payloads().library),
      series: () => ok(payloads().series)
    },
    seerrApiImpl: { requests: () => ok(payloads().requests) },
    maintainerrApiImpl: {
      collections: () => ok(payloads().collections),
      media: (_base, id) => ok(payloads().media.get(id) || [])
    },
    maintainerrActionApiImpl: { keep: () => ok({ code: 1, result: "Success" }) },
    nowImpl
  });

  // Every app answers in the demo, from nowhere.
  service.connect = async (_settings, ids) => ({
    apps: Object.fromEntries(ids.map((id) => [id, { baseUrl: `http://demo-${id}`, key: "demo", name: id }])),
    problems: {}
  });

  return service;
}
