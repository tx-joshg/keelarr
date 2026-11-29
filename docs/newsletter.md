# The newsletter

Each viewer on your Plex server can get their own email, on a schedule you
choose. It is addressed to them and is about them:

- **Top pick.** One title, large. A request of theirs that arrived comes first,
  then new episodes of a show they are watching, then the newest movie.
- **New movies** and **New on TV**, since *their* last email. Shows they watch
  come first. Quality upgrades are left out.
- **Continue watching.** What they started in the last 60 days and did not
  finish, and the next episode of shows where one is waiting.
- **Their watching.** Hours and plays in the last 90 days, compared with the 90
  before, and all time. Only ever their own numbers.

## What it needs

| App | Used for | Required |
| --- | --- | --- |
| Tautulli, connected to Plex | Viewers and their emails, watch history, stats, Play links | Yes |
| Radarr | New movies, artwork | For that section |
| Sonarr | New episodes, artwork, the next episode | For that section |
| Seerr | Who asked for what | No |

Each app has to be in Keelarr's stack. Keelarr reads each API key from the
app's own config file when it sends, the way wiring does, and does not keep it.
Tautulli's API has to be turned on (Settings, Web Interface), which it is by
default.

Viewers are the Plex accounts Tautulli knows, with the email address Plex has
for them. Nobody gets an email until you tick them, or choose "everyone".

## Mail

Any SMTP server works. For Gmail: `smtp.gmail.com`, port 587, STARTTLS, your
Gmail address as the username, and an
[app password](https://support.google.com/accounts/answer/185833), not your
account password.

The password is stored in `data/newsletter-secrets.json`, readable only by
Keelarr's own account, and is never sent back to the browser. To keep it out of
the data folder entirely, set `KEELARR_SMTP_PASSWORD` in the controller's
environment instead; it wins over a stored one.

## Unsubscribing

With **Keelarr Public URL** set, every email has an Unsubscribe link, and mail
apps show their own Unsubscribe button. That page is the only one Keelarr
serves without your password. It accepts only a link Keelarr signed for that
one viewer, does nothing on opening, and unsubscribes on the button press.

Without a public URL, the email asks viewers to reply instead, and you can tick
them off the list.

An unsubscribed viewer is shown as such under Viewers, with **Put back**.

## When it sends

Once per window, on the day and time you choose, in the timezone from Settings.
A window missed because Keelarr was down is not caught up later. Nothing is
lost: each viewer's email covers everything since the last one *they* got, up
to 35 days.

With **Skip viewers with nothing new** on, a viewer with no new arrivals and
nothing half-watched gets no email that week, and their next one still covers
everything since their last.

**Send Now** sends immediately, schedule or not. **Preview** builds a viewer's
email exactly as it would go out, and **Send this to me** mails it to you.

## Not yet

Leaving soon (from Maintainerr), a page where viewers choose what they get,
and Jellyfin without Tautulli are planned next.
