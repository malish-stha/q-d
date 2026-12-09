# q-d

A small personal tool that checks a web page on a schedule and sends a push
notification (via [ntfy](https://ntfy.sh)) when something becomes available.
It runs a real browser with [Playwright](https://playwright.dev).

## Settings

Nothing site-specific is stored in this repository. Settings come from a local
`.env` file (ignored by git) or from environment variables:

| Variable | What it is |
|---|---|
| `SITE_URL` | Address of the site to check |
| `MOVIE_TITLE` | Title to look for |
| `CITY_NAME` | Location to select on the site |
| `SITE_EMAIL`, `SITE_PASSWORD` | Optional sign-in, used locally only |
| `NTFY_TOPIC` | ntfy topic that receives the alerts |

An optional local `halls.json` (also ignored by git) helps the booking step
recognise venues.

## Use

```bash
npm run status                      # what is available right now
npm run watch -- --every 5          # check every 5 minutes, desktop notification when open
npm run book -- --seats 2 --dry-run # go as far as choosing seats, click nothing
node watcher.mjs help               # every option
```

Booking stops at checkout. Paying is always done by hand.

## Scheduled check on GitHub

`.github/workflows/watch.yml` runs `node watcher.mjs alert` every 5 minutes, reading
`SITE_URL`, `MOVIE_TITLE`, `CITY_NAME` and `NTFY_TOPIC` from repository secrets. It
switches itself off after it has sent an alert. To test it: Actions → "Scheduled
check" → Run workflow → tick "Only send a test notification".
