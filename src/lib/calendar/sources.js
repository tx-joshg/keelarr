import { arrRequest } from "../wiring/app-clients.js";

/**
 * What the calendar reads from each app, and the two things it may ask of
 * them: search for a release, or keep a title Maintainerr would remove.
 *
 * Each call returns `{ ok, data, error }`, like the wiring clients, so one
 * app being down costs only its own colour on the grid.
 */

const TIMEOUT_MS = 20_000;

function range(from, to, unmonitored) {
  return `start=${encodeURIComponent(from)}&end=${encodeURIComponent(to)}&unmonitored=${unmonitored ? "true" : "false"}`;
}

export const calendarApi = {
  sonarr: (base, key, { from, to, unmonitored = false }) => arrRequest(base, key, {
    path: `/api/v3/calendar?${range(from, to, unmonitored)}&includeSeries=true&includeEpisodeFile=false&includeEpisodeImages=false`,
    timeoutMs: TIMEOUT_MS
  }),
  radarr: (base, key, { from, to, unmonitored = false }) => arrRequest(base, key, {
    path: `/api/v3/calendar?${range(from, to, unmonitored)}`,
    timeoutMs: TIMEOUT_MS
  }),
  lidarr: (base, key, { from, to, unmonitored = false }) => arrRequest(base, key, {
    path: `/api/v1/calendar?${range(from, to, unmonitored)}&includeArtist=true`,
    timeoutMs: TIMEOUT_MS
  })
};

/**
 * The searches the card's Search now button starts. Each app runs it as one
 * of its own commands, so it shows in that app's task list like any other.
 */
export const searchApi = {
  sonarr: (base, key, ids) => arrRequest(base, key, { method: "POST", path: "/api/v3/command", body: { name: "EpisodeSearch", episodeIds: ids }, timeoutMs: TIMEOUT_MS }),
  radarr: (base, key, ids) => arrRequest(base, key, { method: "POST", path: "/api/v3/command", body: { name: "MoviesSearch", movieIds: ids }, timeoutMs: TIMEOUT_MS }),
  lidarr: (base, key, ids) => arrRequest(base, key, { method: "POST", path: "/api/v1/command", body: { name: "AlbumSearch", albumIds: ids }, timeoutMs: TIMEOUT_MS })
};

/**
 * Keep: an exclusion scoped to the collection's rule group, which is what
 * Maintainerr's own "Exclude" on a collection page does. The title leaves that
 * collection and is not added back by the same rules. Maintainerr has no API
 * key, so none is sent.
 */
export const maintainerrActionApi = {
  keep: (base, { collectionId, mediaServerId }) => arrRequest(base, "", {
    method: "POST",
    path: "/api/rules/exclusion",
    body: { mediaId: String(mediaServerId), collectionId: Number(collectionId), action: 0 },
    timeoutMs: 45_000
  })
};
