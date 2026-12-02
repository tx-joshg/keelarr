import express from "express";
import path from "node:path";
import { randomBytes } from "node:crypto";

import {
  MIN_PASSWORD_LENGTH,
  SESSION_COOKIE,
  buildLogoutCookie,
  buildSessionCookie,
  createSessionToken,
  hashPassword,
  readCookie,
  verifyPassword,
  verifySessionToken
} from "./lib/auth.js";
import { readAuth, writeAuth } from "./lib/store.js";

class KeelarrHttpError extends Error {
  constructor(message, statusCode, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

function logLevelForStatus(statusCode) {
  if (statusCode >= 500) {
    return "error";
  }

  if (statusCode >= 400) {
    return "warn";
  }

  return "info";
}

function requestContext(request) {
  return {
    requestId: request.requestId
  };
}

export function createHttpApp({
  publicDir,
  keelarrApp,
  logger = null,
  readAuthImpl = readAuth,
  writeAuthImpl = writeAuth,
  // Demo mode is a public sandbox against a simulated stack. There is no Docker
  // socket behind it and nothing to protect, so a password would only be a
  // barrier to looking around.
  requireAuth = true
} = {}) {
  const app = express();
  const appLogger = logger?.child ? logger.child({
    component: "http"
  }) : null;

  app.use((request, response, next) => {
    const startedAt = process.hrtime.bigint();
    request.requestId = crypto.randomUUID();
    response.setHeader("x-request-id", request.requestId);

    response.on("finish", () => {
      if (!appLogger) {
        return;
      }

      const shouldLog = request.path.startsWith("/api") || request.path.startsWith("/demo") || response.statusCode >= 400;
      if (!shouldLog) {
        return;
      }

      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      appLogger[logLevelForStatus(response.statusCode)]("http.request", {
        requestId: request.requestId,
        method: request.method,
        path: request.originalUrl,
        statusCode: response.statusCode,
        durationMs: Math.round(durationMs * 100) / 100
      });
    });

    next();
  });

  app.use(express.json({ limit: "1mb" }));

  /**
   * Reports liveness without a password.
   *
   * The container healthcheck used /api/state, which is now behind the gate —
   * leaving it there would mark every authenticated deployment unhealthy. This
   * says only that the process is answering, which is all a healthcheck needs
   * and all an unauthenticated caller should learn.
   */
  app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
  });

  /**
   * Answers before the gate, because the page needs it in order to know which
   * screen to draw — first-run setup, login, or the dashboard.
   */
  app.get("/api/auth/status", async (request, response, next) => {
    try {
      const record = await readAuthImpl();
      const configured = Boolean(record?.hash);

      response.json({
        ok: true,
        required: requireAuth,
        // Distinguishes "no password has ever been set" from "you are signed
        // out": the first needs a setup screen, the second a login.
        configured,
        authenticated: !requireAuth
          || (configured && verifySessionToken(readCookie(request.headers.cookie, SESSION_COOKIE), record.secret)),
        minPasswordLength: MIN_PASSWORD_LENGTH
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/setup", async (request, response, next) => {
    try {
      const existing = await readAuthImpl();

      if (existing?.hash) {
        // Otherwise anyone reaching the port could replace the password of a
        // controller that already has one.
        throw new KeelarrHttpError("A password is already set. Sign in instead.", 409);
      }

      const password = String(request.body?.password || "");

      if (password.length < MIN_PASSWORD_LENGTH) {
        throw new KeelarrHttpError(`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`, 400);
      }

      const record = await hashPassword(password);
      const secret = randomBytes(32).toString("hex");
      await writeAuthImpl({ ...record, secret, createdAt: new Date().toISOString() });

      response.setHeader("Set-Cookie", buildSessionCookie(createSessionToken(secret)));
      response.json({ ok: true, configured: true, authenticated: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/login", async (request, response, next) => {
    try {
      const record = await readAuthImpl();

      if (!record?.hash) {
        throw new KeelarrHttpError("No password has been set yet.", 409);
      }

      if (!(await verifyPassword(String(request.body?.password || ""), record))) {
        // Slow enough to make guessing tedious, short enough not to look broken.
        await new Promise((resolve) => setTimeout(resolve, 750));
        throw new KeelarrHttpError("That password is not correct.", 401);
      }

      response.setHeader("Set-Cookie", buildSessionCookie(createSessionToken(record.secret)));
      response.json({ ok: true, authenticated: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/logout", (_request, response) => {
    response.setHeader("Set-Cookie", buildLogoutCookie());
    response.json({ ok: true, authenticated: false });
  });

  /**
   * The newsletter's unsubscribe page: the one page served without the
   * password, because the people using it are viewers, not the operator.
   *
   * It does exactly one thing, for exactly one viewer, and only with a link
   * this controller signed for that viewer. GET only shows a button, because
   * mail scanners follow links; the unsubscribe itself is a POST, which is also
   * what a mail app's own Unsubscribe button sends (RFC 8058).
   */
  const unsubscribePage = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#141414;color:#f2f2f2;font:16px/1.5 Helvetica,Arial,sans-serif;"><main style="max-width:440px;margin:12vh auto;padding:0 20px;">${body}</main></body></html>`;
  const escapePage = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const newsletterAvailable = () => typeof keelarrApp.unsubscribeNewsletterViewer === "function";

  app.use("/newsletter", (_request, response, next) => {
    response.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
    next();
  });

  app.get("/newsletter/unsubscribe", async (request, response, next) => {
    try {
      const viewerId = String(request.query.u || "");
      const token = String(request.query.t || "");

      if (!newsletterAvailable() || !(await keelarrApp.checkNewsletterUnsubscribe(viewerId, token))) {
        response.status(404).type("html").send(unsubscribePage("Link not recognised", "<h1 style=\"font-size:24px;\">This link doesn't work</h1><p style=\"color:#a8a8a8;\">It may have been copied incompletely. Use the Unsubscribe link in your latest email.</p>"));
        return;
      }

      const action = `/newsletter/unsubscribe?${new URLSearchParams({ u: viewerId, t: token })}`;
      response.type("html").send(unsubscribePage("Unsubscribe", `<h1 style="font-size:24px;">Stop these emails?</h1><p style="color:#a8a8a8;">You won't get the newsletter any more. The server's owner can turn it back on for you.</p><form method="post" action="${escapePage(action)}"><button type="submit" style="background:#e3263b;color:#fff;border:0;border-radius:4px;padding:12px 20px;font-size:16px;font-weight:bold;cursor:pointer;">Unsubscribe</button></form>`));
    } catch (error) {
      next(error);
    }
  });

  app.post("/newsletter/unsubscribe", async (request, response, next) => {
    try {
      const result = newsletterAvailable()
        ? await keelarrApp.unsubscribeNewsletterViewer(String(request.query.u || ""), String(request.query.t || ""))
        : { ok: false };

      if (!result.ok) {
        response.status(404).type("html").send(unsubscribePage("Link not recognised", "<h1 style=\"font-size:24px;\">This link doesn't work</h1>"));
        return;
      }

      const again = result.preferencesPath
        ? `<p><a href="${escapePage(result.preferencesPath)}" style="color:#f2f2f2;">Changed your mind? Choose what you get instead.</a></p>`
        : "";
      response.type("html").send(unsubscribePage("Unsubscribed", `<h1 style="font-size:24px;">You're unsubscribed</h1><p style="color:#a8a8a8;">You won't get the ${escapePage(result.server)} newsletter any more.</p>${again}`));
    } catch (error) {
      next(error);
    }
  });

  /**
   * The viewer's preferences page: how often, which sections, or none at all.
   * Like the unsubscribe page it opens only with a link signed for that one
   * viewer, and it can change nothing but that viewer's own newsletter.
   */
  const CADENCE_WORDS = { weekly: "Every week", biweekly: "Every two weeks", monthly: "Once a month" };
  const preferencesForm = (view, action, saved) => {
    const accent = /^#[0-9a-f]{6}$/i.test(view.accent) ? view.accent : "#e3263b";
    const label = "display:flex;align-items:center;gap:10px;padding:8px 0;font-size:16px;";
    const box = `width:18px;height:18px;accent-color:${accent};`;
    const cadence = view.cadenceOptions.length > 1
      ? `<h2 style="font-size:17px;margin:28px 0 4px;">How often</h2>${view.cadenceOptions.map((option) => `<label style="${label}"><input type="radio" name="cadence" value="${escapePage(option)}" style="${box}" ${option === view.cadence ? "checked" : ""}>${escapePage(CADENCE_WORDS[option])}${option === view.serverCadence ? " <span style=\"color:#a8a8a8;\">(the usual)</span>" : ""}</label>`).join("")}`
      : "";
    const sections = view.sections.length
      ? `<h2 style="font-size:17px;margin:28px 0 4px;">What's in it</h2>${view.sections.map((section) => `<label style="${label}"><input type="checkbox" name="sections" value="${escapePage(section.id)}" style="${box}" ${section.on ? "checked" : ""}>${escapePage(section.label)}</label>`).join("")}`
      : "";

    return unsubscribePage("Your newsletter", `
      <h1 style="font-size:24px;margin-bottom:4px;">Your ${escapePage(view.server)} newsletter</h1>
      <p style="color:#a8a8a8;margin-top:0;">Choose what you get. Only your own email changes.</p>
      ${saved ? `<p style="background:#1f3a24;color:#cfe9d3;border-radius:4px;padding:10px 12px;">Saved.${view.subscribed ? "" : " You won't get the newsletter until you turn it back on here."}</p>` : ""}
      <form method="post" action="${escapePage(action)}">
        <label style="${label}font-weight:bold;"><input type="checkbox" name="subscribed" style="${box}" ${view.subscribed ? "checked" : ""}>Send me the newsletter</label>
        ${cadence}
        ${sections}
        <div style="padding-top:24px;"><button type="submit" style="background:${accent};color:#fff;border:0;border-radius:4px;padding:12px 22px;font-size:16px;font-weight:bold;cursor:pointer;">Save</button></div>
      </form>`);
  };
  const badLink = () => unsubscribePage("Link not recognised", "<h1 style=\"font-size:24px;\">This link doesn't work</h1><p style=\"color:#a8a8a8;\">It may have been copied incompletely. Use the link in your latest email.</p>");
  const preferencesAvailable = () => typeof keelarrApp.describeNewsletterPreferences === "function";

  app.get("/newsletter/preferences", async (request, response, next) => {
    try {
      const viewerId = String(request.query.u || "");
      const token = String(request.query.t || "");
      const view = preferencesAvailable() ? await keelarrApp.describeNewsletterPreferences(viewerId, token) : null;

      if (!view) {
        response.status(404).type("html").send(badLink());
        return;
      }

      const action = `/newsletter/preferences?${new URLSearchParams({ u: viewerId, t: token })}`;
      response.type("html").send(preferencesForm(view, action, false));
    } catch (error) {
      next(error);
    }
  });

  app.post("/newsletter/preferences", express.urlencoded({ extended: false, limit: "4kb", parameterLimit: 20 }), async (request, response, next) => {
    try {
      const viewerId = String(request.query.u || "");
      const token = String(request.query.t || "");
      const result = preferencesAvailable() ? await keelarrApp.saveNewsletterPreferences(viewerId, token, request.body || {}) : { ok: false };

      if (!result.ok) {
        response.status(404).type("html").send(badLink());
        return;
      }

      const view = await keelarrApp.describeNewsletterPreferences(viewerId, token);
      const action = `/newsletter/preferences?${new URLSearchParams({ u: viewerId, t: token })}`;
      response.type("html").send(preferencesForm(view, action, true));
    } catch (error) {
      next(error);
    }
  });

  /**
   * Nothing else lives under /newsletter. The reverse proxy in front of
   * Keelarr may open this prefix to everyone (a Cloudflare Access bypass, so
   * viewers can use their links), so anything that is not one of the two
   * signed pages above stops here instead of falling through to the app's own
   * files and page.
   */
  app.use("/newsletter", (_request, response) => {
    response.status(404).type("html").send(badLink());
  });

  /**
   * The calendar's subscribable feed. Open without the password, like the
   * newsletter's pages, because a phone's calendar app cannot sign in: the
   * long random token in the path is the credential, it only works while the
   * feed is turned on, and replacing it revokes every copy of the old link.
   * It serves titles and dates and nothing else.
   */
  app.get("/calendar/feed/:file", async (request, response, next) => {
    try {
      const match = /^([A-Za-z0-9_-]{24,128})\.ics$/.exec(String(request.params.file || ""));
      const body = match && typeof keelarrApp.calendarFeed === "function" ? await keelarrApp.calendarFeed(match[1]) : null;

      if (!body) {
        response.status(404).type("text/plain").send("No calendar here.");
        return;
      }

      response.setHeader("Cache-Control", "private, max-age=300");
      response.setHeader("X-Robots-Tag", "noindex");
      response.type("text/calendar; charset=utf-8").send(body);
    } catch (error) {
      next(error);
    }
  });

  /**
   * Everything else under /api is gated.
   *
   * Keelarr drives the Docker socket, so an unauthenticated caller here could
   * start, stop, and delete containers on the host. The static files are left
   * open because the page itself has to load in order to show a login form.
   */
  app.use("/api", async (request, response, next) => {
    if (!requireAuth) {
      request.keelarrAuthenticated = true;
      next();
      return;
    }

    try {
      const record = await readAuthImpl();

      if (!record?.hash) {
        throw new KeelarrHttpError("Keelarr has no password set yet. Open the web interface to choose one.", 401, {
          configured: false
        });
      }

      const token = readCookie(request.headers.cookie, SESSION_COOKIE);

      if (!verifySessionToken(token, record.secret)) {
        throw new KeelarrHttpError("Sign in to continue.", 401, { configured: true });
      }

      request.keelarrAuthenticated = true;
      next();
    } catch (error) {
      next(error);
    }
  });

  // Revalidated on every load, so the page picks up a new release at once
  // instead of running the old script against the new server. Unchanged files
  // still come back as a cheap 304.
  app.use(express.static(publicDir, { setHeaders: (response) => response.setHeader("Cache-Control", "no-cache") }));

  app.get("/api/state", async (request, response, next) => {
    try {
      response.json(await keelarrApp.buildState(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/host/detect", async (request, response, next) => {
    try {
      response.json({
        ok: true,
        ...(await keelarrApp.detectHost(null, requestContext(request)))
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/host/detect", async (request, response, next) => {
    try {
      response.json({
        ok: true,
        ...(await keelarrApp.detectHost(request.body || {}, requestContext(request)))
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/settings", async (request, response, next) => {
    try {
      response.json(await keelarrApp.saveSettings(request.body || {}, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/setup", async (request, response, next) => {
    try {
      response.json(await keelarrApp.setup(request.body || {}, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/setup/wizard", async (request, response, next) => {
    try {
      response.json(await keelarrApp.prepareWizard(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  // POST rather than GET: the body carries a candidate selection and the scan
  // results it was judged against, which is request data rather than a resource
  // address — and it is long enough to outgrow a query string on a full catalog.
  app.post("/api/catalog/compatibility", async (request, response, next) => {
    try {
      response.json(await keelarrApp.describeCompatibility(request.body || {}));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/host/browse", async (request, response, next) => {
    try {
      response.json(await keelarrApp.browseDirectories(request.query.path || "/", requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/import/scan", async (request, response, next) => {
    try {
      response.json(await keelarrApp.scanImportInventory(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/import/:containerId/preview", async (request, response, next) => {
    try {
      response.json(await keelarrApp.previewImport(request.params.containerId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/import/:containerId/adopt-draft", async (request, response, next) => {
    try {
      response.json(await keelarrApp.adoptImportAsDraft(request.params.containerId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/import/:containerId/cutover", async (request, response, next) => {
    try {
      // 202: the job is registered, not finished. Poll /api/jobs/:jobId.
      response.status(202).json(
        await keelarrApp.startCutover(request.params.containerId, request.body || {}, requestContext(request))
      );
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/revert-cutover", async (request, response, next) => {
    try {
      response.status(202).json(
        await keelarrApp.startCutoverRevert(request.params.serviceId, request.body || {}, requestContext(request))
      );
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/rollback", async (request, response, next) => {
    try {
      response.status(202).json(
        await keelarrApp.startRollback(request.params.serviceId, request.body || {}, requestContext(request))
      );
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/wiring/check", async (request, response, next) => {
    try {
      response.json(await keelarrApp.describeWiring(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/wiring/apply", async (request, response, next) => {
    try {
      response.status(202).json(await keelarrApp.startWiring(request.body || {}, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/services/:serviceId/removal-preview", async (request, response, next) => {
    try {
      response.json(await keelarrApp.describeRemoval(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/remove", async (request, response, next) => {
    try {
      response.status(202).json(
        await keelarrApp.startRemoval(request.params.serviceId, request.body || {}, requestContext(request))
      );
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/jobs", async (_request, response, next) => {
    try {
      response.json(await keelarrApp.listJobs());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/jobs/:jobId", async (request, response, next) => {
    try {
      response.json(await keelarrApp.getJob(request.params.jobId));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/demo/reset", async (_request, response, next) => {
    try {
      if (typeof keelarrApp.resetDemo !== "function") {
        response.status(404).json({
          ok: false,
          error: "Demo mode is not enabled."
        });
        return;
      }

      response.json(await keelarrApp.resetDemo());
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/generate", async (request, response, next) => {
    try {
      response.json(await keelarrApp.generateServiceFiles(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/install", async (request, response, next) => {
    try {
      response.json(await keelarrApp.installManagedService(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/restart", async (request, response, next) => {
    try {
      response.json(await keelarrApp.restartManagedService(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/check-update", async (request, response, next) => {
    try {
      response.json(await keelarrApp.checkServiceUpdate(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/upgrade", async (request, response, next) => {
    try {
      response.json(await keelarrApp.upgradeManagedService(request.params.serviceId, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/self-update", async (request, response, next) => {
    try {
      response.json(await keelarrApp.describeSelfUpdate(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/self-update/check", async (request, response, next) => {
    try {
      response.json(await keelarrApp.checkSelfUpdate(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/self-update", async (request, response, next) => {
    try {
      response.status(202).json(await keelarrApp.startSelfUpdate(request.body || {}, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/self-update/dismiss", async (request, response, next) => {
    try {
      response.json(await keelarrApp.dismissSelfUpdateNotice(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/check-all", async (request, response, next) => {
    try {
      response.json(await keelarrApp.checkAllUpdates(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/:serviceId/auto-update", async (request, response, next) => {
    try {
      response.json(
        await keelarrApp.setServiceAutoUpdate(request.params.serviceId, request.body || {}, requestContext(request))
      );
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auto-update", async (request, response, next) => {
    try {
      response.json(await keelarrApp.describeAutoUpdate(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auto-update/run", async (request, response, next) => {
    try {
      response.status(202).json(await keelarrApp.runAutoUpdateNow(requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/services/upgrade-all", async (request, response, next) => {
    try {
      response.status(202).json(await keelarrApp.upgradeAll(request.body || {}, requestContext(request)));
    } catch (error) {
      next(error);
    }
  });

  const newsletterRoute = (handler) => async (request, response, next) => {
    try {
      if (typeof keelarrApp.describeNewsletter !== "function") {
        throw new KeelarrHttpError("The newsletter is not available in demo mode.", 404);
      }

      response.json(await handler(request));
    } catch (error) {
      next(error);
    }
  };

  const calendarRoute = (handler) => async (request, response, next) => {
    try {
      if (typeof keelarrApp.describeCalendar !== "function") {
        throw new KeelarrHttpError("The calendar is not available.", 404);
      }

      response.json(await handler(request));
    } catch (error) {
      next(error);
    }
  };

  app.get("/api/calendar", calendarRoute((request) => keelarrApp.describeCalendar({
    start: String(request.query.start || ""),
    end: String(request.query.end || ""),
    force: request.query.refresh === "1"
  })));
  app.post("/api/calendar", calendarRoute((request) => keelarrApp.saveCalendar(request.body || {})));
  app.post("/api/calendar/feed/rotate", calendarRoute(() => keelarrApp.rotateCalendarFeed()));
  app.post("/api/calendar/actions", calendarRoute((request) => keelarrApp.runCalendarAction(request.body || {})));

  app.get("/api/newsletter", newsletterRoute(() => keelarrApp.describeNewsletter()));
  app.post("/api/newsletter", newsletterRoute((request) => keelarrApp.saveNewsletter(request.body || {})));
  app.post("/api/newsletter/verify", newsletterRoute(() => keelarrApp.verifyNewsletterSmtp()));
  app.get("/api/newsletter/viewers", newsletterRoute(() => keelarrApp.listNewsletterViewers()));
  app.get("/api/newsletter/preview/:viewerId", newsletterRoute((request) => keelarrApp.previewNewsletter(request.params.viewerId)));
  app.post("/api/newsletter/test", newsletterRoute((request) => keelarrApp.sendNewsletterTest(request.body || {})));
  app.post("/api/newsletter/send", newsletterRoute(() => keelarrApp.sendNewsletterNow()));
  app.post("/api/newsletter/viewers/:viewerId/resubscribe", newsletterRoute((request) => keelarrApp.resubscribeNewsletterViewer(request.params.viewerId)));

  app.get("/demo/apps/:serviceId", async (request, response, next) => {
    try {
      if (typeof keelarrApp.renderDemoAppPage !== "function") {
        response.status(404).send("Demo mode is not enabled.");
        return;
      }

      const page = await keelarrApp.renderDemoAppPage(request.params.serviceId);
      if (!page) {
        response.status(404).send("Unknown demo app.");
        return;
      }

      response.type("html").send(page);
    } catch (error) {
      next(error);
    }
  });

  app.get(/.*/, (_request, response) => {
    response.sendFile(path.join(publicDir, "index.html"));
  });

  app.use((error, request, response, _next) => {
    appLogger?.error("http.error", {
      requestId: request.requestId || null,
      method: request.method,
      path: request.originalUrl,
      statusCode: error.statusCode || 500,
      message: error.message || "Unexpected server error.",
      details: error.details || null,
      stack: error.stack || null
    });
    response.status(error.statusCode || 500).json({
      ok: false,
      error: error.message || "Unexpected server error.",
      details: error.details || null
    });
  });

  return app;
}
