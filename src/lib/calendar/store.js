import { chmod, readFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { calendarConfigPath, calendarSecretsPath } from "../data-paths.js";
import { writeJson } from "../store.js";
import { normalizeCalendarConfig } from "./config.js";

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return fallback;
    }

    throw error;
  }
}

export async function readCalendarConfig() {
  return normalizeCalendarConfig(await readJson(calendarConfigPath, {}));
}

export async function writeCalendarConfig(config) {
  const normalized = normalizeCalendarConfig(config);
  await writeJson(calendarConfigPath, normalized);
  return normalized;
}

export function newFeedToken() {
  return randomBytes(24).toString("base64url");
}

/**
 * The feed's secret. Made on first read, readable only by the controller's
 * own account, and replaced (which revokes every copy of the old link) on
 * request.
 */
export async function readCalendarSecrets() {
  const stored = await readJson(calendarSecretsPath, {});

  if (typeof stored.feedToken === "string" && stored.feedToken.length >= 24) {
    return stored;
  }

  return writeCalendarSecrets({ ...stored, feedToken: newFeedToken() });
}

export async function writeCalendarSecrets(secrets) {
  await writeJson(calendarSecretsPath, secrets);
  await chmod(calendarSecretsPath, 0o600).catch(() => {});
  return secrets;
}

export function feedTokenMatches(expected, candidate) {
  if (typeof expected !== "string" || typeof candidate !== "string" || !expected || !candidate) {
    return false;
  }

  const a = Buffer.from(expected);
  const b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
}
