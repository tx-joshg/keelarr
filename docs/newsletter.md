# The newsletter

Each viewer on your Plex server can get their own email, on a schedule you
choose. It is addressed to them and is about them:

- **Top pick.** One title, large. A request of theirs that arrived comes first,
  then new episodes of a show they are watching, then the newest movie.
- **New movies** and **New on TV**, since *their* last email. Shows they watch
  come first. Quality upgrades are left out.
- **Continue watching.** What they started in the last 60 days and did not
  finish, and the next episode of shows where one is waiting.
- **Coming up.** The next seven days from the [calendar](calendar.md): new
  episodes of shows they watch, and movies they asked for once they can be
  watched at home.
- **Leaving soon.** What Maintainerr will remove in the next 14 days (you can
  change the window). Things they started come first, then things they asked
  for. Movies they have finished are left out. A title leaving that they never
  touched is shown, but on its own it is not a reason to send them an email.
- **Their watching.** Hours and plays in the last 90 days, compared with the 90
  before, and all time. Only ever their own numbers.

## What it needs

| App | Used for | Required |
| --- | --- | --- |
| Tautulli, connected to Plex | Viewers and their emails, watch history, stats, Play links | Yes |
| Radarr | New movies, artwork | For that section |
| Sonarr | New episodes, artwork, the next episode | For that section |
| Seerr | Who asked for what | No |
| Maintainerr | Leaving soon | For that section |

Each app has to be in Keelarr's stack. Maintainerr has no API key; for the
others, Keelarr reads each API key from the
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

## What viewers can change

With **Keelarr Public URL** set, every email has two links at the bottom:

- **Choose what you get** opens that viewer's own page, where they can:
  - get it less often than you send it (every two weeks or once a month on a
    weekly schedule), never more often,
  - turn off sections they don't want (they can't turn on one you have off),
  - stop it, or turn it back on.
- **Unsubscribe** stops it in one click. Mail apps show their own Unsubscribe
  button too.

These two pages are the only ones Keelarr serves without your password. Each
accepts only a link Keelarr signed for that one viewer, for that one page, and
can change nothing but that viewer's own newsletter. Opening a page changes
nothing; only pressing its button does.

Under Viewers, each viewer's own choices are shown under their name. A viewer
who chose "every two weeks" is skipped by the scheduled run until it is their
turn; **Send Now** still includes them.

Without a public URL, the email asks viewers to reply instead, and you can tick
them off the list.

An unsubscribed viewer is shown as such under Viewers, with **Put back**.

### Behind a login proxy

If Keelarr sits behind Cloudflare Access or another login proxy, viewers can't
open these links until the proxy lets `/newsletter/` through. In Cloudflare,
add a self-hosted Access application for `<your-host>/newsletter` with a
**Bypass** policy that includes **Everyone**, and leave the rest of the host
protected. Keelarr answers only the two signed pages under that prefix and
returns 404 for anything else there.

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

Jellyfin without Tautulli, and an "Ask to keep" button on leaving-soon titles
that you approve in Keelarr, are planned next.
