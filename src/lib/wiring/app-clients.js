/**
 * Which API version each app speaks. Getting this wrong produces a 404 that
 * looks exactly like an unreachable app, so it is data rather than a guess.
 */
export const API_VERSION = Object.freeze({
  radarr: "v3",
  sonarr: "v3",
  lidarr: "v1",
  prowlarr: "v1"
});

/**
 * Longer than the dashboard's liveness probe on purpose. That probe wants a
 * fast answer about whether an app is up; these calls make an app do real work
 * — a connection test reaches out to a third service and waits on it.
 */
const DEFAULT_TIMEOUT_MS = 10_000;

export function speaksArrApi(serviceId) {
  return Boolean(API_VERSION[serviceId]);
}

/**
 * Arr validation failures echo the submitted object back in the response body,
 * API key field and all. Keeping only the two fields that describe the problem
 * stops that body from reaching a job snapshot or an error message.
 */
function scrubValidationErrors(payload) {
  if (!Array.isArray(payload)) {
    return null;
  }

  return payload
    .map((entry) => ({
      propertyName: entry?.propertyName || null,
      errorMessage: entry?.errorMessage || null
    }))
    .filter((entry) => entry.errorMessage);
}

function describeFailure(status, payload) {
  const validation = scrubValidationErrors(payload);

  if (validation?.length) {
    return validation.map((entry) => [entry.propertyName, entry.errorMessage].filter(Boolean).join(": ")).join("; ");
  }

  if (status === 401) {
    return "The app rejected the API key.";
  }

  if (status === 404) {
    return "The app does not offer that endpoint.";
  }

  return `The app answered ${status}.`;
}

/**
 * One request to an Arr-family API.
 *
 * Returns a result rather than throwing, so a single unreachable app degrades
 * one row of the wiring check instead of aborting the whole thing. The key goes
 * in a header, never a query string, and never appears in a returned message.
 */
export async function arrRequest(baseUrl, apiKey, { method = "GET", path, body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}${path}`;

  try {
    const response = await fetch(url, {
      method,
      headers: {
        "X-Api-Key": apiKey,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await response.text();
    let payload = null;

    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      return { ok: false, status: response.status, data: null, error: describeFailure(response.status, payload) };
    }

    return { ok: true, status: response.status, data: payload, error: null };
  } catch (error) {
    // AbortSignal.timeout surfaces as TimeoutError; say so in plain words.
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { ok: false, status: null, data: null, error: reason };
  }
}

function api(serviceId, resource) {
  return `/api/${API_VERSION[serviceId]}/${resource}`;
}

/**
 * SABnzbd's API, which is shaped nothing like the Arr apps'.
 *
 * Everything is one endpoint driven by a `mode` parameter, and the key is a
 * parameter rather than a header. It is sent in a POST body rather than a query
 * string on purpose: a key in a URL ends up in the app's own access log, and
 * SABnzbd accepts either.
 */
export async function sabnzbdRequest(baseUrl, apiKey, params, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const body = new URLSearchParams({ ...params, output: "json", apikey: apiKey });

  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, "")}/api`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      return { ok: false, data: null, error: `SABnzbd answered ${response.status}.` };
    }

    const payload = await response.json();

    // SABnzbd reports failure in the body with a 200 status.
    return payload?.status === false
      ? { ok: false, data: null, error: payload.error || "SABnzbd rejected the request." }
      : { ok: true, data: payload, error: null };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { ok: false, data: null, error: reason };
  }
}

/**
 * Asks qBittorrent whether it will talk to an unauthenticated caller.
 *
 * There is a real answer here, not just a guess. qBittorrent can be set to
 * bypass authentication for clients on a whitelisted subnet, which is how many
 * people run it behind a Docker network — and in that case the Arr apps need no
 * password at all. A 403 means the opposite: credentials exist, only the
 * operator knows them, and Keelarr should say so rather than write a client
 * that cannot log in.
 */
export async function probeQbittorrent(baseUrl, { timeoutMs = 8_000, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/api/v2/app/version`, {
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (response.status === 401 || response.status === 403) {
      return { reachable: true, credentialsKnown: false, error: null };
    }

    if (!response.ok) {
      return { reachable: false, credentialsKnown: null, error: `qBittorrent answered ${response.status}.` };
    }

    return { reachable: true, credentialsKnown: true, error: null };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    // Null rather than false: unreachable is not the same as needing a
    // password, and reporting a prerequisite for an app that is merely still
    // starting would be noise.
    return { reachable: false, credentialsKnown: null, error: reason };
  }
}

/**
 * Asks Jellyfin whether anyone has finished its first-run wizard.
 *
 * `System/Info/Public` is deliberately unauthenticated — it exists so a client
 * can discover a server before logging in — and it carries the one flag that
 * distinguishes "not set up yet" from "set up and working".
 */
export async function probeJellyfin(baseUrl, { timeoutMs = 8_000, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/System/Info/Public`, {
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      return { reachable: false, setupComplete: null, version: null, error: `Jellyfin answered ${response.status}.` };
    }

    const payload = await response.json();

    return {
      reachable: true,
      // Absent on older builds, where the honest answer is that we cannot tell.
      setupComplete: typeof payload?.StartupWizardCompleted === "boolean" ? payload.StartupWizardCompleted : null,
      version: payload?.Version || null,
      error: null
    };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { reachable: false, setupComplete: null, version: null, error: reason };
  }
}

export const sabnzbdApi = {
  /** Counted, never read: these are the operator's paid Usenet credentials. */
  countServers: async (base, key) => {
    const result = await sabnzbdRequest(base, key, { mode: "get_config", section: "servers" });
    return result.ok
      ? { ok: true, data: (result.data?.config?.servers || []).length, error: null }
      : result;
  },

  listCategories: async (base, key) => {
    const result = await sabnzbdRequest(base, key, { mode: "get_config", section: "categories" });
    return result.ok
      ? { ok: true, data: (result.data?.config?.categories || []).map((entry) => entry.name), error: null }
      : result;
  },

  /**
   * Adds a category, mirroring how the existing ones are set up: a folder of
   * the same name under the completed-downloads directory, which is what keeps
   * each app's downloads separated.
   */
  createCategory: (base, key, name) =>
    sabnzbdRequest(base, key, {
      mode: "set_config",
      section: "categories",
      keyword: name,
      name,
      dir: name,
      script: "Default",
      priority: "-100"
    }),

  readHostWhitelist: async (base, key) => {
    const result = await sabnzbdRequest(base, key, {
      mode: "get_config",
      section: "misc",
      keyword: "host_whitelist"
    });

    if (!result.ok) {
      return result;
    }

    const value = result.data?.config?.misc?.host_whitelist;
    const entries = Array.isArray(value)
      ? value
      : String(value || "").split(",");

    return { ok: true, data: entries.map((entry) => entry.trim()).filter(Boolean), error: null };
  },

  /**
   * Replaces the whole whitelist, so callers must pass the entries they want
   * kept as well as the ones they are adding. SABnzbd has no append.
   */
  setHostWhitelist: (base, key, entries) =>
    sabnzbdRequest(base, key, {
      mode: "set_config",
      section: "misc",
      keyword: "host_whitelist",
      value: entries.join(",")
    })
};

/**
 * Bazarr's API, which is settings-shaped rather than resource-shaped.
 *
 * The Arr apps expose collections you POST a new item to. Bazarr has one
 * settings document you patch, and it type-checks what it is given: sending the
 * string "False" for a boolean is answered with 406 and a complaint naming the
 * expected type. So values go over as JSON, where a boolean stays a boolean.
 */
export const bazarrApi = {
  systemStatus: (base, key) => bazarrRequest(base, key, "/api/system/status"),
  getSettings: (base, key) => bazarrRequest(base, key, "/api/system/settings"),
  getLanguageProfiles: async (base, key) => {
    const result = await bazarrRequest(base, key, "/api/system/languages/profiles");
    return result.ok ? { ok: true, data: Array.isArray(result.data) ? result.data : [], error: null } : result;
  },
  /**
   * Writes settings the way Bazarr's own UI does: form-encoded keys named
   * `settings-<section>-<field>`.
   *
   * Nested JSON is accepted with 204 and silently ignored — verified against a
   * live instance, where the values came back unchanged. Since a 204 means
   * nothing either way, callers must read back rather than trust the status.
   *
   * Generous timeout: enabling a link makes Bazarr reach out to that app, and
   * the request does not return until it has.
   */
  updateSettings: (base, key, params) =>
    bazarrRequest(base, key, "/api/system/settings", {
      method: "POST",
      form: params,
      timeoutMs: 90_000
    })
};

async function bazarrRequest(baseUrl, apiKey, path, { method = "GET", form = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        "X-API-KEY": apiKey,
        Accept: "application/json",
        ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {})
      },
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await response.text();

    if (!response.ok) {
      // Its validation errors name the field and the expected type, which is
      // more use than the status alone.
      return { ok: false, data: null, error: text.trim().slice(0, 200) || `Bazarr answered ${response.status}.` };
    }

    return { ok: true, data: text ? JSON.parse(text) : null, error: null };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { ok: false, data: null, error: reason };
  }
}

/**
 * The read-only surface the wiring check needs.
 *
 * `testall` is included despite being a POST: it runs each app's own connection
 * tests against what is already configured and changes nothing. That is what
 * lets a read-only check report whether existing wiring actually works, rather
 * than only whether it looks plausible.
 *
 * SABnzbd's own surface is separate, above, because its API is shaped nothing
 * like these.
 */
export const arrApi = {
  systemStatus: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "system/status") }),
  listDownloadClients: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "downloadclient") }),
  listRootFolders: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "rootfolder") }),
  listRemotePathMappings: (serviceId, base, key) =>
    arrRequest(base, key, { path: api(serviceId, "remotepathmapping") }),
  listApplications: (base, key) => arrRequest(base, key, { path: "/api/v1/applications" }),
  // Prowlarr's own term for a helper it routes an indexer through. FlareSolverr
  // is the only one this stack has a use for.
  listIndexerProxies: (base, key) => arrRequest(base, key, { path: "/api/v1/indexerproxy" }),
  // Only ever counted. Indexers carry paid credentials, so Keelarr reads
  // whether any exist and never touches them.
  listIndexers: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "indexer") }),
  testAllDownloadClients: (serviceId, base, key) =>
    arrRequest(base, key, { method: "POST", path: api(serviceId, "downloadclient/testall") }),
  testAllApplications: (base, key) => arrRequest(base, key, { method: "POST", path: "/api/v1/applications/testall" }),

  // --- writes ---
  //
  // The schema endpoints matter: an app's field list changes between versions,
  // so payloads are built by patching values into the template the app itself
  // hands out rather than from a list written here.
  downloadClientSchema: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "downloadclient/schema") }),
  applicationSchema: (base, key) => arrRequest(base, key, { path: "/api/v1/applications/schema" }),
  indexerProxySchema: (base, key) => arrRequest(base, key, { path: "/api/v1/indexerproxy/schema" }),

  testIndexerProxy: (base, key, body) =>
    // Longer than anything else here, and deliberately longer than Prowlarr's
    // own patience. Testing this proxy makes Prowlarr ask FlareSolverr to fetch
    // a real URL through a headless browser, and it sends maxTimeout: 60000 —
    // so it will wait a full minute. Measured on a QNAP: 53 seconds for the
    // request, and 61 seconds for the browser to start at all. A client
    // deadline below what the app itself allows does not detect a failure, it
    // manufactures one.
    arrRequest(base, key, { method: "POST", path: "/api/v1/indexerproxy/test", body, timeoutMs: 120_000 }),
  createIndexerProxy: (base, key, body) =>
    arrRequest(base, key, { method: "POST", path: "/api/v1/indexerproxy", body, timeoutMs: 25_000 }),

  // Test endpoints take a full candidate body rather than an id, so a payload
  // can be checked before it is written. Note that Arr apps validate on save
  // anyway — these calls exist to fail early with a clearer message, not to
  // substitute for that.
  testDownloadClient: (serviceId, base, key, body) =>
    // Generous: the app is making its own network round trip to a third
    // service, and a slow answer is not the same as a wrong one.
    arrRequest(base, key, { method: "POST", path: api(serviceId, "downloadclient/test"), body, timeoutMs: 45_000 }),
  testApplication: (base, key, body) =>
    arrRequest(base, key, { method: "POST", path: "/api/v1/applications/test", body, timeoutMs: 25_000 }),

  createDownloadClient: (serviceId, base, key, body) =>
    arrRequest(base, key, { method: "POST", path: api(serviceId, "downloadclient"), body, timeoutMs: 25_000 }),
  createApplication: (base, key, body) =>
    arrRequest(base, key, { method: "POST", path: "/api/v1/applications", body, timeoutMs: 25_000 }),
  listQualityProfiles: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "qualityprofile") }),
  listMetadataProfiles: (serviceId, base, key) => arrRequest(base, key, { path: api(serviceId, "metadataprofile") }),
  createRootFolder: (serviceId, base, key, body) =>
    arrRequest(base, key, { method: "POST", path: api(serviceId, "rootfolder"), body, timeoutMs: 25_000 })
};

/**
 * Seerr's API, which is settings-shaped like Bazarr's but collection-shaped
 * underneath: one array of server entries per kind, patched as a whole.
 *
 * The header is `X-API-Key`, and the key is base64 rather than hex — see
 * `parseSeerrApiKey`. Errors come back as `{ message }` rather than the Arr
 * apps' array of per-field complaints, so the message is the useful part.
 */
async function seerrRequest(baseUrl, apiKey, path, { method = "GET", body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        "X-API-Key": apiKey,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await response.text();
    let payload = null;

    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        return { ok: false, status: response.status, data: null, error: "Seerr rejected the API key." };
      }

      // Its own sentence where it has one. Seerr answers a failed connection
      // test with 500 and "Failed to connect to Radarr", which says more than
      // the status does — though not which part failed, so callers should not
      // present it as a diagnosis.
      return {
        ok: false,
        status: response.status,
        data: null,
        error: payload?.message || `Seerr answered ${response.status}.`
      };
    }

    return { ok: true, status: response.status, data: payload, error: null };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { ok: false, status: null, data: null, error: reason };
  }
}

/** Seerr calls Radarr and Sonarr servers its "DVR" settings; both share one shape. */
const SEERR_DVR_KINDS = Object.freeze({ radarr: "radarr", sonarr: "sonarr" });

export function seerrDvrKind(serviceId) {
  return SEERR_DVR_KINDS[serviceId] || null;
}

/**
 * Whether Seerr has finished its setup wizard.
 *
 * Unauthenticated on purpose — this is the endpoint Seerr's own container
 * healthcheck uses, so it answers before an API key exists. That matters
 * because a freshly installed Seerr has no key to read, and the difference
 * between "not reachable" and "reachable but nobody has run the wizard" is the
 * difference between a fault and a chore only the operator can do.
 */
export async function probeSeerr(baseUrl, { timeoutMs = 8_000, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/api/v1/settings/public`, {
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      return { reachable: false, initialized: null, error: `Seerr answered ${response.status}.` };
    }

    const payload = await response.json();

    return {
      reachable: true,
      initialized: typeof payload?.initialized === "boolean" ? payload.initialized : null,
      error: null
    };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { reachable: false, initialized: null, error: reason };
  }
}

export const seerrApi = {
  listServers: async (base, key, kind) => {
    const result = await seerrRequest(base, key, `/api/v1/settings/${kind}`);
    return result.ok
      ? { ok: true, data: Array.isArray(result.data) ? result.data : [], error: null }
      : result;
  },

  /**
   * Tests a candidate server, and returns what Seerr learned while testing.
   *
   * This is the one place in the codebase where a test is load-bearing rather
   * than merely cautious: Seerr will not accept a server without a quality
   * profile id and a root folder, and the test response is where those come
   * from. So the write genuinely cannot be built without testing first.
   */
  testServer: (base, key, kind, body) =>
    seerrRequest(base, key, `/api/v1/settings/${kind}/test`, { method: "POST", body, timeoutMs: 45_000 }),

  createServer: (base, key, kind, body) =>
    seerrRequest(base, key, `/api/v1/settings/${kind}`, { method: "POST", body, timeoutMs: 25_000 })
};

/**
 * Maintainerr's settings API.
 *
 * It has no authentication of its own — its source says so beside the URL
 * schema, and the operator is expected to put it behind a proxy. So no key is
 * read or sent; Keelarr reaches it on the shared network the same way it
 * reaches everything else.
 *
 * Its failure shape is unusual: a connection test that fails is still a 200,
 * carrying `{ status: "NOK", message }`. Reading only the HTTP status would
 * report every failed test as a pass, so `status` is what decides here.
 */
async function maintainerrRequest(baseUrl, path, { method = "GET", body = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await response.text();
    let payload = null;

    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      // NestJS validation errors carry an array of messages; anything else a
      // single one. Neither echoes the submitted API key back.
      const message = Array.isArray(payload?.message) ? payload.message.join(" ") : payload?.message;
      return {
        ok: false,
        status: response.status,
        data: null,
        error: message || `Maintainerr answered ${response.status}.`
      };
    }

    if (payload && typeof payload === "object" && payload.status === "NOK") {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: payload.message && payload.message !== "Failure" && payload.message !== "Failed"
          ? payload.message
          : "Maintainerr refused the change."
      };
    }

    return { ok: true, status: response.status, data: payload, error: null };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? `No answer within ${timeoutMs / 1000}s.` : error.message;
    return { ok: false, status: null, data: null, error: reason };
  }
}

/**
 * The apps Maintainerr can be pointed at, and how it stores each one.
 *
 * Radarr and Sonarr are lists — Maintainerr holds several of each, identified
 * by URL. Seerr and Tautulli are single blocks. Ombi is absent only because
 * Keelarr cannot read its API key.
 */
const MAINTAINERR_TARGETS = Object.freeze({
  radarr: { kind: "radarr", shape: "list" },
  sonarr: { kind: "sonarr", shape: "list" },
  seerr: { kind: "seerr", shape: "single" },
  tautulli: { kind: "tautulli", shape: "single" }
});

export function maintainerrTarget(serviceId) {
  return MAINTAINERR_TARGETS[serviceId] || null;
}

export const maintainerrApi = {
  /**
   * What Maintainerr has for one target, always as a list so the caller
   * reconciles one shape. A single block with no URL is an empty list.
   */
  list: async (base, kind) => {
    const result = await maintainerrRequest(base, `/api/settings/${kind}`);

    if (!result.ok) {
      return result;
    }

    if (Array.isArray(result.data)) {
      return { ok: true, data: result.data, error: null };
    }

    return { ok: true, data: result.data?.url ? [result.data] : [], error: null };
  },

  /** Whether a media server is connected — the step only the operator can do. */
  mediaServerReady: async (base) => {
    const result = await maintainerrRequest(base, "/api/settings/test/setup");
    return result.ok ? result.data === true : null;
  },

  test: (base, kind, body) =>
    maintainerrRequest(base, `/api/settings/test/${kind}`, { method: "POST", body, timeoutMs: 30_000 }),

  save: (base, kind, body) =>
    maintainerrRequest(base, `/api/settings/${kind}`, { method: "POST", body, timeoutMs: 20_000 })
};
