import { chmod, readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";

import { newsletterConfigPath, newsletterSecretsPath, newsletterStatePath } from "../data-paths.js";
import { writeJson } from "../store.js";
import { normalizeNewsletterConfig } from "./config.js";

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

export async function readNewsletterConfig() {
  return normalizeNewsletterConfig(await readJson(newsletterConfigPath, {}));
}

export async function writeNewsletterConfig(config) {
  const normalized = normalizeNewsletterConfig(config);
  await writeJson(newsletterConfigPath, normalized);
  return normalized;
}

export async function readNewsletterState() {
  const stored = await readJson(newsletterStatePath, {});
  return {
    lastWindowKey: stored.lastWindowKey || null,
    lastRunAt: stored.lastRunAt || null,
    lastJobId: stored.lastJobId || null,
    users: stored.users && typeof stored.users === "object" ? stored.users : {}
  };
}

export async function writeNewsletterState(state) {
  await writeJson(newsletterStatePath, state);
  return state;
}

/**
 * The SMTP password and the key that signs unsubscribe links.
 *
 * Readable only by the controller's own account, like auth.json. The signing
 * key is made on first read, so every install has its own and nothing has to
 * set it up.
 */
export async function readNewsletterSecrets() {
  const stored = await readJson(newsletterSecretsPath, {});

  if (typeof stored.signingKey === "string" && stored.signingKey.length >= 32) {
    return stored;
  }

  return writeNewsletterSecrets({ ...stored, signingKey: randomBytes(32).toString("hex") });
}

export async function writeNewsletterSecrets(secrets) {
  await writeJson(newsletterSecretsPath, secrets);
  await chmod(newsletterSecretsPath, 0o600).catch(() => {});
  return secrets;
}
