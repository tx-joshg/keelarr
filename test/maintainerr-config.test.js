import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeStacks } from "../src/lib/generator.js";
import { buildImportPreview } from "../src/lib/import-planner.js";
import { buildAdoptionIssues, matchSupportedService } from "../src/lib/import-scanner.js";
import { readConfigMountSource } from "../src/lib/runtimes/docker-runtime.js";
import { buildComposeSpec, configMountTarget, getServiceDefinition } from "../src/lib/service-catalog.js";
import { normalizeSettings } from "../src/lib/store.js";

async function tempRoot(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "keelarr-maintainerr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function settingsAt(root, extra = {}) {
  return normalizeSettings({
    initialized: true,
    stackRoot: path.join(root, "stacks"),
    configRoot: path.join(root, "config"),
    mediaRoot: path.join(root, "media"),
    downloadsRoot: path.join(root, "downloads"),
    selectedServiceIds: ["maintainerr", "radarr"],
    ...extra
  });
}

test("Maintainerr keeps its data at /opt/data", () => {
  assert.equal(configMountTarget("maintainerr"), "/opt/data");
});

test("the Maintainerr compose runs as the stack identity, mounts no media, and pins UI_PORT", async (t) => {
  const root = await tempRoot(t);
  const settings = settingsAt(root);
  const spec = buildComposeSpec(settings, settings.services.maintainerr);
  const service = spec.services.maintainerr;

  assert.equal(service.user, "${PUID}:${PGID}");
  assert.deepEqual(service.volumes, ["${CONFIG_DIR}:/opt/data"]);
  assert.deepEqual(service.ports, ["${PORT}:6246"]);
  assert.equal(service.environment.UI_PORT, "6246");
  assert.equal(service.environment.PUID, undefined);
});

test("UI_PORT follows an overridden port, so the listener stays on the mapped port", async (t) => {
  const root = await tempRoot(t);
  const settings = settingsAt(root, { serviceOverrides: { maintainerr: { port: 6300 } } });
  const definition = getServiceDefinition("maintainerr");

  assert.equal(definition.buildEnvironment(settings.services.maintainerr).UI_PORT, "6300");
});

test("generating Maintainerr creates its data directory and hands it to the stack identity", async (t) => {
  const root = await tempRoot(t);
  const settings = settingsAt(root);
  const chowned = [];

  const writes = await writeStacks(settings, ["maintainerr"], {
    chownImpl: async (target, uid, gid) => chowned.push([target, uid, gid])
  });

  const maintainerr = settings.services.maintainerr;
  assert.equal(writes[0].configDir.created, true);
  assert.deepEqual(chowned, [[maintainerr.configDir, Number(settings.puid), Number(settings.pgid)]]);
  assert.match(await readFile(maintainerr.composePath, "utf8"), /:\/opt\/data/);
});

const inspectFor = (image) => ({
  Config: { Image: image },
  HostConfig: { NetworkMode: "bridge" }
});

test("adoption recognises Maintainerr under its current and former image names", () => {
  for (const image of [
    "ghcr.io/maintainerr/maintainerr:latest",
    "maintainerr/maintainerr:latest",
    "ghcr.io/jorenn92/maintainerr:2.0",
    "jorenn92/maintainerr:latest"
  ]) {
    const match = matchSupportedService({ ...inspectFor(image), Name: "/my-cleanup" });
    assert.equal(match?.serviceId, "maintainerr", image);
  }
});

test("adoption accepts a Maintainerr mounted at /opt/data and flags one on /config", async (t) => {
  const root = await tempRoot(t);
  const source = path.join(root, "maintainerr-data");
  await mkdir(source);
  const inspect = inspectFor("ghcr.io/maintainerr/maintainerr:latest");
  const match = matchSupportedService({ ...inspect, Name: "/maintainerr" });

  const good = await buildAdoptionIssues(match, inspect, [{ type: "bind", source, target: "/opt/data" }]);
  assert.equal(good.some((issue) => issue.level === "error"), false, JSON.stringify(good));

  const bad = await buildAdoptionIssues(match, inspect, [{ type: "bind", source, target: "/config" }]);
  assert.ok(bad.some((issue) => issue.level === "error" && issue.message.includes("/opt/data")));
});

test("the import preview preserves Maintainerr's /opt/data mount", async (t) => {
  const root = await tempRoot(t);
  const settings = settingsAt(root);

  const preview = await buildImportPreview(settings, {
    containerId: "maintainerrdemo",
    containerName: "maintainerr",
    image: "ghcr.io/maintainerr/maintainerr:latest",
    recognized: true,
    serviceId: "maintainerr",
    serviceName: "Maintainerr",
    matchedBy: "image",
    status: "running",
    restartPolicy: "unless-stopped",
    networkMode: "bridge",
    ports: [{ hostPort: "6246", containerPort: "6246" }],
    mounts: [{ type: "bind", source: "/srv/maintainerr", target: "/opt/data" }],
    networks: [],
    envKeys: ["TZ"],
    issues: [],
    adoptable: true
  });

  const config = preview.preservation.find((item) => item.label === "Config");
  assert.equal(config.target, "/opt/data");
  assert.equal(config.source, "/srv/maintainerr");
  assert.notEqual(config.status, "missing");
});

test("config snapshots look for Maintainerr's mount at /opt/data", async (t) => {
  const root = await tempRoot(t);
  const argsFile = path.join(root, "args");
  const stub = path.join(root, "docker");
  await writeFile(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf 'bind|/srv/maintainerr'\n`);
  await chmod(stub, 0o755);

  const mount = await readConfigMountSource({ dockerBin: stub }, { id: "maintainerr", containerName: "maintainerr" });

  assert.deepEqual(mount, { type: "bind", source: "/srv/maintainerr" });
  assert.match(await readFile(argsFile, "utf8"), /Destination "\/opt\/data"/);
});
