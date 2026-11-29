import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A link that can do one thing for one viewer.
 *
 * The unsubscribe page is the only page Keelarr serves without its password,
 * so what it accepts is narrow: a viewer id and a signature over that id and
 * this purpose. It cannot be turned into a link for anyone else, or for any
 * other action, without the key that only this controller holds.
 */
export function signViewerToken(signingKey, purpose, viewerId) {
  return createHmac("sha256", signingKey).update(`${purpose}:${viewerId}`).digest("base64url");
}

export function verifyViewerToken(signingKey, purpose, viewerId, token) {
  if (!signingKey || !viewerId || typeof token !== "string" || !token) {
    return false;
  }

  const expected = Buffer.from(signViewerToken(signingKey, purpose, viewerId));
  const candidate = Buffer.from(token);

  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

export function unsubscribeUrl(publicUrl, signingKey, viewerId) {
  if (!publicUrl) {
    return null;
  }

  const params = new URLSearchParams({ u: viewerId, t: signViewerToken(signingKey, "unsubscribe", viewerId) });
  return `${publicUrl}/newsletter/unsubscribe?${params}`;
}

/**
 * The viewer's own preferences page. A different purpose from unsubscribe, so
 * a forwarded unsubscribe link cannot open someone's preferences, nor the
 * reverse.
 */
export function preferencesUrl(publicUrl, signingKey, viewerId) {
  if (!publicUrl) {
    return null;
  }

  return `${publicUrl}${preferencesPath(signingKey, viewerId)}`;
}

export function preferencesPath(signingKey, viewerId) {
  const params = new URLSearchParams({ u: viewerId, t: signViewerToken(signingKey, "preferences", viewerId) });
  return `/newsletter/preferences?${params}`;
}
