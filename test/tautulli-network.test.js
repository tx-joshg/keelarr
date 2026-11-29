import test from "node:test";
import assert from "node:assert/strict";

import { parseTautulliApiKey, readApiKey } from "../src/lib/wiring/api-keys.js";
import { addSharedNetwork } from "../src/lib/generator.js";

const KEY = "0123456789abcdef0123456789abcdef";
const INI = `[General]
http_port = 8181
api_enabled = 1
api_key = ${KEY}
[PMS]
pms_ip = 192.168.2.2
pms_token = should-never-be-read
`;

const reader = (files) => async (_s, container, file) => files[`${container}:${file}`] ?? null;

// --- Tautulli's key ---

test("Tautulli's key is read from the [General] section of config.ini", () => {
  assert.equal(parseTautulliApiKey(INI), KEY);
});

test("a Tautulli with its API switched off yields no key", () => {
  assert.equal(parseTautulliApiKey(INI.replace("api_enabled = 1", "api_enabled = 0")), null);
});

test("the Plex token beside the key is never mistaken for it", () => {
  assert.equal(parseTautulliApiKey("[General]\napi_enabled = 1\n[PMS]\napi_key = nope\n"), null);
});

test("a Tautulli with no key does not hold the wiring job waiting", async () => {
  const result = await readApiKey({ dockerBin: "docker" }, { id: "tautulli", name: "Tautulli", containerName: "tautulli" }, {
    readContainerFileImpl: reader({ "tautulli:/config/config.ini": "[General]\napi_enabled = 0\n" })
  });

  // Only "pending" is waited on; a switched-off API is a choice, not a stage.
  assert.equal(result.descriptor.state, "missing");
  assert.equal(result.key, null);
});

test("Tautulli's key is read through the usual path, and only its fingerprint is shown", async () => {
  const result = await readApiKey({ dockerBin: "docker" }, { id: "tautulli", name: "Tautulli", containerName: "tautulli" }, {
    readContainerFileImpl: reader({ "tautulli:/config/config.ini": INI })
  });

  assert.equal(result.key, KEY);
  assert.ok(!JSON.stringify(result.descriptor).includes(KEY));
});

// --- moving imported stacks onto the shared network ---

test("an imported app on Docker's default bridge moves to the shared network", () => {
  const spec = {
    name: "tautulli",
    services: { tautulli: { image: "ghcr.io/tautulli/tautulli", network_mode: "bridge", ports: ["8181:8181"] } }
  };

  assert.equal(addSharedNetwork(spec, "tautulli"), "default-bridge");
  assert.equal(spec.services.tautulli.network_mode, undefined);
  assert.deepEqual(spec.services.tautulli.networks, ["keelarr"]);
  assert.deepEqual(spec.networks.keelarr, { external: true, name: "keelarr" });
  // Published ports are what the LAN and any tunnel use; they must not move.
  assert.deepEqual(spec.services.tautulli.ports, ["8181:8181"]);
});

test("an imported app on its own project network keeps it and joins the shared one", () => {
  const spec = { name: "ombi", services: { ombi: { image: "lscr.io/linuxserver/ombi", ports: ["3579:3579"] } } };

  assert.equal(addSharedNetwork(spec, "ombi"), "project-network");
  assert.deepEqual(spec.services.ombi.networks, ["default", "keelarr"]);
});

test("host networking, macvlan and named networks are left exactly as imported", () => {
  const host = { services: { radarr: { network_mode: "host" } } };
  const named = {
    services: { sabnzbd: { networks: { "qnet-static-eth1": { ipv4_address: "192.168.2.10" } } } },
    networks: { "qnet-static-eth1": { external: true } }
  };
  const before = JSON.stringify(named);

  assert.equal(addSharedNetwork(host, "radarr"), false);
  assert.equal(host.services.radarr.network_mode, "host");
  assert.equal(addSharedNetwork(named, "sabnzbd"), false);
  assert.equal(JSON.stringify(named), before);
});

test("the explanation says what moves, why, and that links stay the same", async () => {
  const { describeNetworkMove } = await import("../src/lib/import-planner.js");
  const message = describeNetworkMove("Tautulli", "default-bridge");

  assert.match(message, /Tautulli/);
  assert.match(message, /shared "keelarr" network/);
  assert.match(message, /reach it by name/);
  assert.match(message, /stay exactly the same/);
});
