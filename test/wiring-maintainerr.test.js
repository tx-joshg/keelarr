import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";

import { WiringService } from "../src/lib/app-services/wiring-service.js";
import { JOB_STATUS, JobRegistry } from "../src/lib/jobs.js";
import { createLogger } from "../src/lib/logger.js";
import { normalizeSettings } from "../src/lib/store.js";
import { RECONCILE_STATE, reconcileMaintainerrTarget } from "../src/lib/wiring/reconcile.js";
import { findMissingPrerequisites } from "../src/lib/wiring/prerequisites.js";

const noop = () => {};
const silentLogger = createLogger({
  level: "error",
  filePath: path.join(tmpdir(), "keelarr-test.log"),
  consoleImpl: { debug: noop, info: noop, warn: noop, error: noop, log: noop }
});

const RADARR_KEY = "0123456789abcdef0123456789abcdef";
const SONARR_KEY = "fedcba9876543210fedcba9876543210";
const SEERR_KEY = "MTc2MDAwMDAwMDAwMGE0ZTNmYzEtNGE5Yi00ZjAwLTljMWEtYmIyMmNjMzM0NDU1";
const LONG_AGO = "2026-08-01T00:00:00.000Z";
const PORTS = { radarr: 7878, sonarr: 8989, seerr: 5055, tautulli: 8181, maintainerr: 6246 };
const TAUTULLI_KEY = "abcdefabcdefabcdefabcdefabcdefab";

// --- reconcile ---

test("a Maintainerr entry is matched on URL, ignoring case and a trailing slash", () => {
  const result = reconcileMaintainerrTarget([{ id: 1, serverName: "Films", url: "HTTP://radarr:7878/" }], {
    appName: "Radarr",
    url: "http://radarr:7878"
  });

  // The name is free text the operator typed, so it never decides identity.
  assert.equal(result.state, RECONCILE_STATE.CORRECT);
});

test("one Maintainerr entry pointing elsewhere is drift, never rewritten", () => {
  const result = reconcileMaintainerrTarget([{ id: 1, url: "http://192.168.2.2:7878" }], {
    appName: "Radarr",
    url: "http://radarr:7878"
  });

  assert.equal(result.state, RECONCILE_STATE.DRIFT);
  assert.deepEqual(result.changes, [{ field: "url", from: "http://192.168.2.2:7878", to: "http://radarr:7878" }]);
});

test("an empty Maintainerr list is absent", () => {
  assert.equal(reconcileMaintainerrTarget([], { appName: "Radarr", url: "http://radarr:7878" }).state, RECONCILE_STATE.ABSENT);
});

// --- the prerequisite ---

test("a Maintainerr with no media server says what to do and links straight to it", () => {
  const missing = findMissingPrerequisites({
    apps: new Map([["maintainerr", { reachable: true, mediaServerReady: false }]]),
    services: [{ id: "maintainerr", name: "Maintainerr" }],
    appUrls: { maintainerr: "http://192.168.2.2:6246/" }
  });

  assert.equal(missing.length, 1);
  assert.equal(missing[0].link, "http://192.168.2.2:6246/services/media-server");
  assert.match(missing[0].summary, /sign in/i);
});

test("a Maintainerr whose media server state is unknown asks for nothing", () => {
  const missing = findMissingPrerequisites({
    apps: new Map([["maintainerr", { reachable: true, mediaServerReady: null }]]),
    services: [{ id: "maintainerr", name: "Maintainerr" }],
    appUrls: {}
  });

  assert.deepEqual(missing, []);
});

// --- the job ---

function inspectFor(name, port, address) {
  return {
    Name: `/${name}`,
    State: { Running: true, StartedAt: LONG_AGO },
    HostConfig: { NetworkMode: "keelarr" },
    Config: { ExposedPorts: { [`${port}/tcp`]: {} } },
    NetworkSettings: { Networks: { keelarr: { IPAddress: address } }, Ports: {} },
    Mounts: [{ Source: "/share/Media", Destination: "/Media" }]
  };
}

function createHarness(overrides = {}) {
  const calls = [];
  const selected = overrides.selected || ["radarr", "sonarr", "maintainerr"];
  const settings = normalizeSettings({
    initialized: true,
    hostUrl: "http://198.51.100.2",
    mediaRoot: "/share/Media",
    selectedServiceIds: selected
  });

  const service = new WiringService({
    logger: silentLogger,
    jobs: new JobRegistry({ logger: silentLogger }),
    sleepImpl: async () => {},
    pathExistsImpl: async () => true,
    ensureLibraryFolderImpl: async () => ({ ok: true, created: false, hostPath: "/share/Media/Movies" }),
    loadSettingsImpl: async () => settings,
    appendActivityImpl: async () => {},
    inspectContainersImpl: async () => [
      ...selected.map((id, index) => inspectFor(id, PORTS[id], `172.30.0.${10 + index}`)),
      inspectFor("keelarr", 4687, "172.30.0.2")
    ],
    inspectNetworkDriversImpl: async () => new Map([["keelarr", "bridge"]]),
    readApiKeyImpl: async (_settings, target) => ({
      key: (overrides.unreadableKeys || []).includes(target.id)
        ? null
        : { radarr: RADARR_KEY, sonarr: SONARR_KEY, seerr: SEERR_KEY, tautulli: TAUTULLI_KEY }[target.id] || null,
      descriptor: { found: true, state: "found", source: "x", fingerprint: "aabbccdd" },
      downloadSettings: null
    }),
    probeSeerrImpl: async () => ({ reachable: true, initialized: true, error: null }),
    seerrApiImpl: {
      listServers: async () => ({ ok: true, data: [{ id: 0, hostname: "radarr", port: 7878 }], error: null }),
      testServer: async () => ({ ok: false, data: null, error: "not expected" }),
      createServer: async () => ({ ok: false, data: null, error: "not expected" })
    },
    maintainerrApiImpl: {
      list: async (_base, kind) => {
        calls.push({ call: "list", kind });
        return overrides.listFails
          ? { ok: false, data: null, error: "Maintainerr answered 500." }
          : { ok: true, data: overrides.existing?.[kind] || [], error: null };
      },
      mediaServerReady: async () => overrides.mediaServerReady ?? false,
      test: async (_base, kind, body) => {
        calls.push({ call: "test", kind, body });
        return overrides.testResult || { ok: true, data: { status: "OK", message: "5.0" }, error: null };
      },
      save: async (_base, kind, body) => {
        calls.push({ call: "save", kind, body });
        return overrides.saveResult || { ok: true, data: { status: "OK", data: { id: 1 } }, error: null };
      }
    },
    arrApiImpl: {
      systemStatus: async () => ({ ok: true, data: { version: "5.0" }, error: null }),
      listDownloadClients: async () => ({ ok: true, data: [], error: null }),
      listRootFolders: async () => ({ ok: true, data: [{ path: "/Media/Films" }], error: null }),
      listApplications: async () => ({ ok: true, data: [], error: null }),
      listIndexers: async () => ({ ok: true, data: [{ id: 1 }], error: null }),
      testAllDownloadClients: async () => ({ ok: true, data: [], error: null }),
      testAllApplications: async () => ({ ok: true, data: [], error: null })
    }
  });

  return { service, calls };
}

async function settle(job) {
  while (job.status === JOB_STATUS.PENDING || job.status === JOB_STATUS.RUNNING) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  return job;
}

const cleanupLinks = (report) => report.links.filter((link) => link.kind === "cleanup-source");

test("an unwired Maintainerr is reported as needing Radarr and Sonarr", async () => {
  const { service } = createHarness();
  const links = cleanupLinks(await service.describeWiring());

  assert.deepEqual(links.map((link) => link.target).sort(), ["radarr", "sonarr"]);
  assert.ok(links.every((link) => link.state === RECONCILE_STATE.ABSENT));
  assert.equal(links.find((link) => link.target === "radarr").address.url, "http://radarr:7878");
});

test("the missing media server sign-in is surfaced alongside the links", async () => {
  const { service } = createHarness();
  const report = await service.describeWiring();

  assert.ok(report.prerequisites.some((entry) => entry.serviceId === "maintainerr"));
});

test("a Maintainerr whose lists cannot be read is unknown, not unconfigured", async () => {
  const { service } = createHarness({ listFails: true });
  const links = cleanupLinks(await service.describeWiring());

  assert.ok(links.every((link) => link.state !== RECONCILE_STATE.ABSENT));
});

test("an already-pointed Maintainerr proposes nothing", async () => {
  const { service } = createHarness({
    existing: {
      radarr: [{ id: 1, serverName: "Radarr", url: "http://radarr:7878" }],
      sonarr: [{ id: 2, serverName: "Sonarr", url: "http://sonarr:8989/" }]
    }
  });
  const links = cleanupLinks(await service.describeWiring());

  assert.ok(links.every((link) => link.state === RECONCILE_STATE.CORRECT));
});

test("applying tests each target through Maintainerr, then saves it with the real key", async () => {
  const { service, calls } = createHarness();
  const job = await settle(service.startWiring());
  const writes = calls.filter((entry) => entry.call === "test" || entry.call === "save");

  assert.equal(job.status, JOB_STATUS.SUCCEEDED);
  assert.deepEqual(
    writes.map((entry) => `${entry.call}:${entry.kind}`),
    ["test:radarr", "save:radarr", "test:sonarr", "save:sonarr"]
  );
  assert.deepEqual(writes[1].body, { serverName: "Radarr", url: "http://radarr:7878", apiKey: RADARR_KEY });
  assert.ok(job.result.created.includes("Maintainerr → Radarr"));
  assert.ok(job.result.created.includes("Maintainerr → Sonarr"));
});

test("Seerr is given to Maintainerr in its own single-block shape", async () => {
  const { service, calls } = createHarness({ selected: ["radarr", "seerr", "maintainerr"] });
  await settle(service.startWiring());
  const save = calls.find((entry) => entry.call === "save" && entry.kind === "seerr");

  assert.deepEqual(save.body, { url: "http://seerr:5055", api_key: SEERR_KEY });
});

test("a refused Maintainerr test writes nothing", async () => {
  const { service, calls } = createHarness({
    testResult: { ok: false, data: null, error: "Connection refused" }
  });
  const job = await settle(service.startWiring());

  assert.equal(calls.some((entry) => entry.call === "save"), false);
  assert.equal(job.status, JOB_STATUS.FAILED);
  assert.match(job.error.message, /Connection refused/);
});

test("a save that returns no id is a failure, not a created link", async () => {
  const { service } = createHarness({ saveResult: { ok: true, data: { status: "OK" }, error: null } });
  const job = await settle(service.startWiring());

  assert.equal(job.status, JOB_STATUS.FAILED);
  assert.match(job.error.message, /did not store it/);
});

test("a stack without Maintainerr never touches its API", async () => {
  const { service, calls } = createHarness({ selected: ["radarr"] });
  const report = await service.describeWiring();

  assert.equal(cleanupLinks(report).length, 0);
  assert.equal(calls.length, 0);
});

test("Tautulli is given to Maintainerr by name on the shared network, with its own key", async () => {
  const { service, calls } = createHarness({ selected: ["tautulli", "maintainerr"] });
  const job = await settle(service.startWiring());
  const save = calls.find((entry) => entry.call === "save" && entry.kind === "tautulli");

  assert.equal(job.status, JOB_STATUS.SUCCEEDED);
  assert.deepEqual(save.body, { url: "http://tautulli:8181", api_key: TAUTULLI_KEY });
});

test("a Tautulli with no readable key is reported once, not failed on every run", async () => {
  const { service, calls } = createHarness({ selected: ["tautulli", "maintainerr"], unreadableKeys: ["tautulli"] });
  const links = cleanupLinks(await service.describeWiring());

  assert.equal(links[0].state, "blocked");
  assert.match(links[0].reason, /Turn on its API/);
  assert.equal(calls.some((entry) => entry.call === "test"), false);
});
