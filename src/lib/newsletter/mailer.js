import nodemailer from "nodemailer";

/**
 * The one place that talks SMTP.
 *
 * A pooled transport, so a send to a dozen viewers is one connection rather
 * than a dozen logins, paced to stay under the per-minute limits Gmail and
 * similar providers apply to a personal account.
 */
export function createMailer(config, password, { createTransportImpl = nodemailer.createTransport } = {}) {
  const transport = createTransportImpl({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecurity === "tls",
    requireTLS: config.smtpSecurity === "starttls",
    // "None" has to mean none. Without this, a relay that offers STARTTLS is
    // upgraded anyway, and fails on the self-signed certificate local relays
    // usually have.
    ignoreTLS: config.smtpSecurity === "none",
    auth: config.smtpUser ? { user: config.smtpUser, pass: password || "" } : undefined,
    pool: true,
    maxConnections: 1,
    rateDelta: 60_000,
    rateLimit: 20,
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
    // Message content is ours and never names a file or URL to fetch, so the
    // switches that would let it are off.
    disableFileAccess: true,
    disableUrlAccess: true
  });

  const from = config.fromName ? { name: config.fromName, address: config.fromAddress } : config.fromAddress;

  return {
    verify: () => transport.verify(),
    send({ to, subject, html, text, unsubscribeUrl = null }) {
      return transport.sendMail({
        from,
        to,
        replyTo: config.replyTo || undefined,
        subject,
        html,
        text,
        // RFC 8058: mail apps show their own Unsubscribe button and POST here.
        ...(unsubscribeUrl
          ? {
              headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
              list: { unsubscribe: { url: unsubscribeUrl, comment: "Unsubscribe" } }
            }
          : {})
      });
    },
    close: () => transport.close()
  };
}

/**
 * An SMTP failure in words, without anything the server echoed back. Some
 * servers repeat the attempted username in their rejection.
 */
export function describeSmtpError(error) {
  const code = error?.code || "";

  if (code === "EAUTH") {
    return "The mail server rejected the username or password. For Gmail, use an app password.";
  }

  if (code === "ECONNECTION" || code === "ETIMEDOUT" || code === "ESOCKET" || code === "EDNS") {
    return "Could not reach the mail server. Check the host, the port and the security setting.";
  }

  if (code === "EENVELOPE") {
    return "The mail server refused the sender or the recipient address.";
  }

  return "The mail server refused the message.";
}
