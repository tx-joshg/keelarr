# The calendar

One calendar for the whole stack, on the **Calendar** page:

| Colour | From | What it shows |
| --- | --- | --- |
| Blue | Sonarr | Each monitored episode at its air time, with premieres and finales marked |
| Yellow | Radarr | Each movie's digital and physical release days (cinema dates are off by default) |
| Green | Lidarr | Album release days |
| Red | Maintainerr | The day each title in a removing collection is deleted |
| Purple, dashed | Keelarr | The nightly update window, when any app has auto-update on, and each newsletter send |

Seerr adds no dates of its own. When it is in the stack, a title someone
requested shows who, and **Requested only** narrows the calendar to those.

Each event is **downloaded** (filled), **upcoming** (pale), or **released but not
downloaded** (red outline). An episode counts as missing an hour after it has
finished airing, so one that is still importing is not flagged.

Big drops are folded into one line, so they do not fill a whole day:

- three or more episodes of one show on the same day (a season released at once);
- five or more titles leaving one Maintainerr collection on the same day. The
  card lists every title, has a box to find one, and has a **Keep** button on
  each.

A movie whose digital and physical releases fall on the same day is one entry.
Folding can be turned off in the calendar settings.

## Views

- **Month**: the default on a laptop. Click a day for everything on it.
- **Week**: seven columns.
- **Agenda**: the next four weeks as a list, with artwork. A phone opens here.

All times are in Keelarr's time zone (Settings), the same one the update window
and the newsletter use.

## The event card

Click any event for its card: when, status, who asked for it, and a link that
opens the title in its own app.

- **Search now**, on anything not yet downloaded, asks Sonarr, Radarr or Lidarr
  to search for that episode, movie or album. It runs as the app's own command
  and shows in that app's task list.
- **Keep**, on a title Maintainerr is about to remove, excludes it from that
  collection's rules, which is what Maintainerr's own Exclude button does. It
  asks you to confirm first, and it can be undone in Maintainerr.

Both are written to Keelarr's Activity log.

## Subscribing from a phone

Turn on **Calendar feed** in the calendar's settings (the gear) and copy the
link into Google Calendar, Apple Calendar or Outlook as a subscription. It
covers the last 7 days and the next 60, and calendar apps refresh it on their
own schedule, usually every few hours.

The link is the only thing that opens the feed, because a phone's calendar app
cannot sign in to Keelarr. Treat it like a password: anyone with it can read
titles and dates, and nothing else. **New link** stops the old one working at
once. Turning the feed off closes it for every link.

For a phone to reach the feed from outside your network, Keelarr has to be
published (for example through a Cloudflare Tunnel) at the address you open it
on.

## How it reads the apps

The same way wiring and the newsletter do: each app's address is worked out
from Keelarr's side of the network, and its API key is read from the app's own
config when needed and never kept. Answers are cached for five minutes; the
refresh button reads again. If one app does not answer, only its colour is
missing, and a line above the calendar says which.

## The newsletter

The calendar also feeds the newsletter's **Coming up** section: the next seven
days of new episodes of shows that viewer watches, and movies they asked for
once they can be watched at home. Viewers can turn it off on their own
preferences page, like any other section.
