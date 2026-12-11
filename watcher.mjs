#!/usr/bin/env node
// Showtime reader + booking assistant for a cinema website, driven in a real browser.
// Settings (site, title, city, sign-in) come from .env or environment variables; see README.
// It never pays: booking stops at checkout so you can review and pay yourself.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import net from 'node:net';
import { readFileSync } from 'node:fs';

// Node gives each server address only 250 ms to connect by default; too short on slow links.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

const HERE = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(HERE, '.env')); } catch { /* no .env: use the environment */ }

// Keep this project's browser inside node_modules ("0"), so other Playwright tools on the
// machine can't delete it when they update theirs. Install with: npm run install-browser
process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';
const { chromium } = await import('playwright');
const SITE = (process.env.SITE_URL || '').replace(/\/+$/, '');
const PROFILE_DIR = path.join(HERE, '.browser-profile'); // keeps your login between runs

// ---------- CLI ----------
const [cmd = 'help', ...rest] = process.argv.slice(2);
const opts = parseArgs(rest);
const MOVIE = opts.movie || process.env.MOVIE_TITLE || '';
const CITY = opts.city || process.env.CITY_NAME || '';

function parseArgs(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
    const key = args[i].slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else { o[key] = next; i++; }
  }
  return o;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const log = (...a) => console.log(...a);

// ---------- browser helpers ----------
async function openBrowser({ headed }) {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: !headed,
    viewport: { width: 1400, height: 950 },
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);
  return { ctx, page };
}

async function go(page, urlPath) {
  const res = await page.goto(SITE + urlPath, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(1500);
  await debugSnap(page, `${urlPath} (before city)`, res?.status());
  await ensureCity(page, urlPath);
  await debugSnap(page, urlPath, res?.status());
}

// Keep a screenshot and the text of the page a failed check ended on (local only, git-ignored).
async function saveFailure(page) {
  if (process.env.GITHUB_ACTIONS) return;
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = path.join(HERE, '.failures');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await page.screenshot({ path: path.join(dir, `${stamp}.png`) }).catch(() => {});
  const text = await page.innerText('body').catch((e) => `(no body: ${e.message})`);
  writeFileSync(path.join(dir, `${stamp}.txt`), `url: ${page.url()}\ntitle: ${await page.title().catch(() => '')}\n\n${text.slice(0, 3000)}\n`);
}

// With DEBUG_DIR set, save a screenshot and the page text of every page visited.
// (The GitHub workflow encrypts this folder before attaching it to the run.)
async function debugSnap(page, label, status) {
  const dir = process.env.DEBUG_DIR;
  if (!dir) return;
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  const n = String((debugSnap.n = (debugSnap.n || 0) + 1)).padStart(2, '0');
  await page.screenshot({ path: path.join(dir, `${n}.png`) }).catch(() => {});
  const text = await page.innerText('body').catch((e) => `(no body: ${e.message})`);
  const html = await page.content().catch(() => '');
  writeFileSync(path.join(dir, `${n}.txt`),
    `label: ${label}\nstatus: ${status}\nurl: ${page.url()}\ntitle: ${await page.title().catch(() => '')}\n` +
    `ua: ${await page.evaluate(() => navigator.userAgent).catch(() => '')}\nhtml length: ${html.length}\n\n` +
    `--- body text ---\n${text.slice(0, 4000)}\n\n--- html head ---\n${html.slice(0, 3000)}\n`);
}

// The site asks for a city on first visit and then redirects to the home page.
async function ensureCity(page, urlPath) {
  const popup = page.locator('.show-details-popup.show');
  const cityBtn = popup.locator('button.tile', { hasText: CITY });
  if (!(await cityBtn.count())) return;
  await cityBtn.first().click();
  await page.waitForTimeout(2500);
  await page.goto(SITE + urlPath, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(1500);
}

// ---------- sign-in ----------
// Credentials come from .env (SITE_EMAIL / SITE_PASSWORD), never from this file.

const signInLink = (page) => page.locator('header, nav, body').getByText('Sign in', { exact: true }).first();

async function isSignedIn(page) {
  return !(await signInLink(page).isVisible().catch(() => false));
}

// Returns true when signed in. Without credentials it leaves sign-in to you.
async function ensureSignedIn(page) {
  if (await isSignedIn(page)) return true;
  const { SITE_EMAIL: email, SITE_PASSWORD: password } = process.env;
  if (!email || !password) { log('No SITE_EMAIL/SITE_PASSWORD in .env; you will need to sign in by hand.'); return false; }
  await signInLink(page).click();
  const form = page.locator('.modal.show').last();
  await form.locator('input[placeholder="Enter email"]').fill(email);
  await form.locator('input[type="password"]').fill(password);
  await form.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForTimeout(4000);
  if (await isSignedIn(page)) { log(`Signed in as ${email}.`); return true; }
  const msg = (await page.locator('#toast-container, .modal.show').allInnerTexts().catch(() => [])).join(' ').replace(/\s+/g, ' ').trim();
  log(`Sign-in did not go through${msg ? `: ${msg.slice(0, 200)}` : ''}.`);
  return false;
}

// Close the age-rating notice ("Cancel / Confirm") if it shows up.
async function acceptAgeNotice(page) {
  const btn = page.locator('.show-details-popup.show button.confirm_design_btn');
  if (!(await btn.count())) return false;
  // A layer inside the pop-up sometimes covers the button, so click it directly.
  await btn.first().evaluate((b) => b.click());
  await page.waitForTimeout(1500);
  return true;
  return false;
}

// ---------- reading ----------
// Find the movie on the Now Showing / Coming Soon lists.
async function findMovie(page) {
  for (const [listPath, section] of [['/now-showing', 'Now Showing'], ['/upcoming', 'Coming Soon']]) {
    await go(page, listPath);
    // The movie cards load after the page itself; wait for them instead of a fixed delay.
    await page.locator('article[title]').first().waitFor({ timeout: 20000 }).catch(() => {});
    const cards = await page.$$eval('article[title]', (as) =>
      as.map((a) => ({
        title: a.getAttribute('title'),
        label: a.querySelector('.movie_card_new_label')?.textContent.trim() || '',
      })));
    const want = norm(MOVIE);
    const hit = cards.find((c) => norm(c.title) === want) || cards.find((c) => norm(c.title).includes(want));
    if (!hit) continue;

    // Open its card to learn the movie id from the URL (/movie-details/<id>/<lang>/...).
    const card = page.locator(`article[title="${hit.title.replace(/"/g, '\\"')}"]:visible`).first();
    await card.scrollIntoViewIfNeeded();
    await card.hover();
    await card.click({ force: true });
    await page.waitForURL(/movie-details|now-showing-booking/, { timeout: 20000 });
    const m = page.url().match(/(?:movie-details|now-showing-booking)\/(\d+)\/(\d+)/);
    if (!m) throw new Error('Could not read movie id from ' + page.url());
    const releaseText = (await page.innerText('body')).match(/Release Date\s*([^\n]+)/)?.[1]?.trim();
    return { title: hit.title, section, movieId: m[1], langId: m[2], release: releaseText || (/\d{4}/.test(hit.label) ? hit.label : '') };
  }
  return null;
}

function bookingPath(movie) { return `/now-showing-booking/${movie.movieId}/${movie.langId}/`; }

// Read every date tab on the booking page: [{date, shows:[{cinema, lang, time, format}]}]
async function readShowtimes(page, movie) {
  await go(page, bookingPath(movie));
  await acceptAgeNotice(page);
  const body = await page.innerText('body');
  if (/No shows found/i.test(body)) return [];

  const tiles = page.locator('article.booking_date_n_day');
  const n = await tiles.count();
  const out = [];
  for (let i = 0; i < n; i++) {
    const tile = tiles.nth(i);
    const label = (await tile.innerText()).replace(/\s+/g, ' ').trim(); // e.g. "Dec 18 Fri"
    await tile.click({ force: true });
    await page.waitForTimeout(1800);
    await acceptAgeNotice(page);
    const shows = await page.$$eval('.booking_shows_wrapper', (blocks) =>
      blocks.flatMap((b) => {
        const cinema = b.querySelector('.booking_shows_screen_n_price h5')?.textContent.trim() || '?';
        const lang = b.querySelector('.booking_shows_screen_n_price h6')?.textContent.trim() || '';
        return [...b.querySelectorAll('.show-time-flow')].map((t, idx) => ({
          cinema, lang, idx,
          time: t.textContent.trim(),
          format: t.parentElement.querySelector('button')?.textContent.trim() || '',
        }));
      }));
    out.push({ date: toIsoDate(label), label, shows });
  }
  return out;
}

// "Dec 18 Fri" -> "2026-12-18" (rolls into next year if the month is earlier than now)
function toIsoDate(label) {
  const m = label.match(/([A-Za-z]{3})\s+(\d{1,2})/);
  if (!m) return label;
  const month = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[1].toLowerCase()) / 3;
  const now = new Date();
  let year = now.getFullYear();
  if (month < now.getMonth() - 1) year++;
  return `${year}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

function printShowtimes(movie, days) {
  log(`\n🎬 ${movie.title}  (${movie.section}${movie.release ? `, release: ${movie.release}` : ''})`);
  log(`   ${SITE}${bookingPath(movie)}\n`);
  if (!days.length || days.every((d) => !d.shows.length)) {
    log('   No showtimes are open for booking yet.');
    return;
  }
  for (const d of days) {
    log(`📅 ${d.date} (${d.label})`);
    const byCinema = {};
    for (const s of d.shows) (byCinema[`${s.cinema} ${s.lang}`] ||= []).push(s.format ? `${s.time} [${s.format}]` : s.time);
    for (const [c, times] of Object.entries(byCinema)) log(`   ${c.padEnd(28)} ${times.join('  ')}`);
    log('');
  }
}

// quiet: print nothing (the phone alert runs in public CI logs).
async function status({ quiet = false } = {}) {
  const { ctx, page } = await openBrowser({ headed: false });
  try {
    const movie = await findMovie(page);
    if (!movie) {
      await saveFailure(page);
      if (!quiet) log(`"${MOVIE}" is not listed in ${CITY} right now.`);
      return null;
    }
    const days = await readShowtimes(page, movie);
    if (quiet) { /* nothing */ } else if (opts.json) log(JSON.stringify({ movie, days }, null, 2)); else printShowtimes(movie, days);
    return { movie, days };
  } finally { await ctx.close(); }
}

// ---------- watching ----------
// Desktop notification, plus a phone alert when NTFY_TOPIC is set.
function notify(title, msg) {
  process.stdout.write('\x07');
  execFile('notify-send', ['-u', 'critical', title, msg], () => {});
  if (process.env.NTFY_TOPIC) sendNtfy(title, msg).catch((e) => log(`phone alert failed: ${e.message}`));
}

async function watch() {
  const minutes = Number(opts.every || 10);
  log(`Watching every ${minutes} min for "${MOVIE}" showtimes in ${CITY}. Ctrl+C to stop.`);
  let failures = 0;
  let warned = false;
  for (;;) {
    try {
      const r = await status();
      // Not finding the title at all usually means the site changed or blocked us: treat as a failure.
      if (!r) throw new Error(`"${MOVIE}" not found on the site's movie lists`);
      failures = 0;
      if (warned) { warned = false; notify('Watcher is working again', 'Checks are succeeding again.'); }
      const total = r?.days.reduce((a, d) => a + d.shows.length, 0) || 0;
      const match = total > 0 && pickShow(r.days);
      if (match) {
        notify(`🎟️ ${r.movie.title} booking is OPEN`, `${match.show.cinema} ${match.day.date} ${match.show.time}. ${opts['auto-book'] ? 'Picking seats now…' : 'Run: npm run book'}`);
        if (opts['auto-book']) { await book(); }
        return;
      }
      if (total > 0 && !watch.toldOther) {
        // Open somewhere, just not where you asked: say so once, keep watching.
        watch.toldOther = true;
        const where = [...new Set(r.days.flatMap((d) => d.shows.map((s) => s.cinema)))].join(', ');
        const wanted = [opts.cinema, opts.date, opts.after && `from ${opts.after}`, opts.before && `before ${opts.before}`].filter(Boolean).join(', ') || 'your choice';
        notify(`${r.movie.title}: booking has started`, `Open at ${where}. No show matches yet (${wanted}); still watching.`);
      }
      log(`[${new Date().toLocaleString()}] ${total ? `${total} shows open, none match yet` : 'not open yet'}; checking again in ${minutes} min.`);
    } catch (e) {
      const why = e.message.split('\n')[0];
      log(`[${new Date().toLocaleString()}] check failed: ${why}`);
      // Warn once after 3 failures in a row, so a broken watcher never goes unnoticed.
      if (++failures === 3 && !warned) {
        warned = true;
        notify('⚠️ Watcher is failing', `${failures} checks in a row failed: ${why.slice(0, 150)}. Look at the laptop.`);
      }
    }
    await new Promise((r) => setTimeout(r, minutes * 60_000));
  }
}

// ---------- phone alert (ntfy.sh) ----------
// One check. If showtimes are open, push a phone notification to the ntfy topic in NTFY_TOPIC.
// Writes "open=true|false" to $GITHUB_OUTPUT so the GitHub workflow can switch itself off.
async function sendNtfy(title, message, extra = {}) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) throw new Error('NTFY_TOPIC is not set.');
  const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    body: message,
    // HTTP headers must be plain ASCII; emoji go in Tags instead.
    headers: { Title: title.replace(/[^\x20-\x7E]/g, '').trim(), Priority: extra.priority || 'urgent', Tags: extra.tags || 'tickets', ...(extra.click ? { Click: extra.click } : {}) },
  });
  if (!res.ok) throw new Error(`ntfy returned ${res.status}`);
}

async function alert() {
  const { appendFileSync } = await import('node:fs');
  const setOutput = (v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `open=${v}\n`);
  if (opts.test) {
    await sendNtfy('Watcher is set up', `You will get an alert here when booking opens for "${MOVIE}".`, { priority: 'default', tags: 'white_check_mark' });
    log('Test notification sent.');
    setOutput(false);
    return;
  }
  const r = await status({ quiet: true });
  const days = r?.days.filter((d) => d.shows.length) || [];
  if (!days.length) { log(r ? 'Checked: not open yet.' : 'Checked: title not listed.'); setOutput(false); return; }
  const lines = days.slice(0, 4).map((d) => `${d.date}: ${[...new Set(d.shows.map((s) => s.cinema))].join(', ')}`);
  await sendNtfy(`${r.movie.title} booking is OPEN`,
    `${lines.join('\n')}\nTap to book, or open your laptop and run: npm run book`,
    { click: SITE + bookingPath(r.movie) });
  log('Checked: open; phone alert sent.');
  setOutput(true);
}

// ---------- booking ----------
// All shows that match the filters, on the earliest day that has any: { day, shows } or null.
function matchingShows(days) {
  const wantDate = opts.date; // YYYY-MM-DD
  const wantCinema = opts.cinema && norm(opts.cinema);
  const wantTime = opts.time && norm(opts.time);
  const wantFormat = opts.format && norm(opts.format);
  // On the earliest matching day, prefer a show whose label mentions --prefer (default: Atmos).
  const prefer = norm(opts.prefer || 'atmos');
  for (const d of days) {
    if (wantDate && d.date !== wantDate) continue;
    const after = opts.after ? toMinutes(String(opts.after)) : 0;
    const before = opts.before ? toMinutes(String(opts.before)) : 24 * 60;
    const matches = d.shows.filter((s) =>
      toMinutes(s.time) >= after && toMinutes(s.time) < before &&
      (!wantCinema || norm(s.cinema).includes(wantCinema)) &&
      (!wantTime || norm(s.time) === wantTime) &&
      (!wantFormat || norm(s.format).includes(wantFormat)));
    if (matches.length) return { day: d, shows: matches };
  }
  return null;
}

// "07:15 PM" / "7 pm" / "19:15" -> minutes after midnight
function toMinutes(t) {
  const m = t.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) return 0;
  let h = Number(m[1]) % 12;
  if (!m[3] ? Number(m[1]) >= 12 : /pm/i.test(m[3])) h += 12;
  return h * 60 + Number(m[2] || 0);
}

const isPreferred = (s) => norm(`${s.format} ${s.lang}`).includes(norm(opts.prefer || 'atmos'));

function pickShow(days) {
  const m = matchingShows(days);
  return m && { day: m.day, show: m.shows.find(isPreferred) || m.shows[0] };
}

// ---------- halls ----------
// The site lists each cinema's halls with seat counts on /cinema-details/<id> ("AUDI 1 | 130 | ...").
// The seat map never names its hall, so a show's hall is recognised by its number of seats.
const hallName = (s) => s.replace(/\s+/g, ' ').trim().replace(/^audi\s*0*(\d+)$/i, 'Audi $1');
const hallCache = {};

// Those pages often render blank, so a local halls.json (not in git) is used first:
// { "cinema name": [["Audi 1", 130], ["Audi 2", 170]], ... }. Other cinemas are looked up live.
let KNOWN_HALLS = {};
try { KNOWN_HALLS = JSON.parse(readFileSync(path.join(HERE, 'halls.json'), 'utf8')); } catch { /* none */ }

async function hallsOf(page, cinema) {
  if (hallCache[cinema]) return hallCache[cinema];
  const known = Object.entries(KNOWN_HALLS).find(([k]) => norm(cinema).includes(norm(k)));
  if (known) return (hallCache[cinema] = known[1].map(([name, seats]) => ({ name, seats })));
  const id = await page.evaluate((cinema) => {
    const city = JSON.parse(localStorage.getItem('selected_city') || '{}');
    const c = (city.cinema_array || []).find((c) => c.translation_data.some((t) => cinema.toLowerCase().includes(t.cinema_name.toLowerCase())));
    return c?.cinema_id;
  }, cinema);
  let halls = [];
  if (id) {
    await go(page, `/cinema-details/${id}`);
    for (let k = 0; k < 10 && !/\baudi\s*\d/i.test(await page.innerText('body')); k++) await page.waitForTimeout(1000);
    const lines = (await page.innerText('body')).split('\n').map((l) => l.trim()).filter(Boolean);
    lines.forEach((l, i) => { if (/^audi\s*\d+$/i.test(l) && /^\d+$/.test(lines[i + 1] || '')) halls.push({ name: hallName(l), seats: Number(lines[i + 1]) }); });
    // the page can list one hall twice under different spellings ("AUDI 2" and "Audi 02")
    halls = halls.filter((h, i) => halls.findIndex((x) => x.name === h.name) === i);
  }
  return (hallCache[cinema] = halls);
}

function identifyHall(halls, seatCount) {
  if (!halls.length) return '?';
  const best = Math.min(...halls.map((h) => Math.abs(h.seats - seatCount)));
  if (best > Math.max(5, seatCount * 0.1)) return '?';
  return halls.filter((h) => Math.abs(h.seats - seatCount) === best).map((h) => h.name).join('/');
}

// Lower is better. --hall "Audi 2, Audi 1" sets the order; otherwise bigger halls first.
function hallRank(halls, hall) {
  const names = hall.split('/');
  const order = opts.hall
    ? String(opts.hall).split(',').map((h) => hallName(h))
    : [...halls].sort((a, b) => b.seats - a.seats).map((h) => h.name);
  const i = Math.min(...names.map((n) => order.indexOf(n)).filter((i) => i >= 0));
  return Number.isFinite(i) ? i : order.length;
}

// Pick N adjacent free seats: favour rows about 2/3 of the way back, then the middle of the row.
// The chosen cells get a data-pick attribute so clickSeats() hits exactly those.
async function chooseSeats(page, count) {
  return page.evaluate((count) => {
    document.querySelectorAll('[data-pick]').forEach((e) => e.removeAttribute('data-pick'));
    const rows = [...document.querySelectorAll('table.seat_plan .seat_cell > span')].map((label) => {
      const tr = label.closest('tr');
      const cells = [...tr.querySelectorAll('.seat_cell')].filter((c) => !c.querySelector('span'));
      let n = 0;
      const seats = cells.map((cell) => {
        const img = cell.querySelector('img');
        if (img) n++;
        const free = !!img && getComputedStyle(img).cursor === 'pointer' && !/selected|sold|reserved|unavailable/i.test(cell.className);
        return { cell, free, number: img ? n : null };
      });
      return { row: label.textContent.trim(), seats };
    }).filter((r) => r.row); // some halls have unlabelled spacer rows
    const target = rows.length * 0.66;
    let best = null;
    rows.forEach((r, ri) => {
      const width = r.seats.length;
      for (let s = 0; s + count <= width; s++) {
        const run = r.seats.slice(s, s + count);
        if (!run.every((x) => x.free)) continue;
        const score = Math.abs(ri - target) / rows.length + Math.abs(s + count / 2 - width / 2) / width;
        if (!best || score < best.score) best = { score, row: r.row, run };
      }
    });
    if (!best) return null;
    best.run.forEach((x) => x.cell.setAttribute('data-pick', '1'));
    return { row: best.row, score: best.score, seats: best.run.map((x) => `${best.row}${x.number}`) };
  }, count);
}

async function clickSeats(page) {
  const seats = page.locator('[data-pick] img');
  const n = await seats.count();
  for (let i = 0; i < n; i++) { await seats.nth(i).click(); await page.waitForTimeout(700); }
}

// Open one show's seat map (viewing only; nothing is held until seats are clicked).
async function openShow(page, movie, day, show) {
  await go(page, bookingPath(movie));
  await acceptAgeNotice(page);
  const [mon, date] = day.label.split(' ');
  await page.locator('article.booking_date_n_day', { hasText: date }).filter({ hasText: mon }).first().click({ force: true });
  await page.waitForTimeout(1800);
  await acceptAgeNotice(page);
  const block = page.locator('.booking_shows_wrapper').filter({ has: page.locator('h5', { hasText: show.cinema }) }).first();
  await block.locator('.show-time-flow').nth(show.idx).click();
  await page.waitForTimeout(1500);
  await acceptAgeNotice(page);
  await page.locator('table.seat_plan').waitFor({ timeout: 20000 });
  return page.locator('table.seat_plan td .seat_cell img').count();
}

async function book() {
  const seatsWanted = Number(opts.seats || 2);
  const dryRun = !!opts['dry-run'];
  const { ctx, page } = await openBrowser({ headed: !dryRun });
  let keepOpen = false;
  try {
    // Sign in first so the short seat hold is not spent on the login form.
    await go(page, '/');
    await ensureSignedIn(page);
    const movie = await findMovie(page);
    if (!movie) throw new Error(`"${MOVIE}" is not listed right now.`);
    const days = await readShowtimes(page, movie);
    const cand = matchingShows(days);
    if (!cand) {
      printShowtimes(movie, days);
      throw new Error('No show matches your --date/--cinema/--time/--format choice (or none are open yet).');
    }
    const day = cand.day;
    let pick = { show: cand.shows[0] };

    if (cand.shows.length > 1) {
      // Several shows that day: look at each one's seat map, work out its hall, score its best seats.
      const scan = cand.shows.slice(0, Number(opts['max-scan'] || 8));
      log(`\n${day.date}: comparing ${scan.length} matching shows (hall + best free seats)...`);
      const results = [];
      for (const show of scan) {
        const halls = await hallsOf(page, show.cinema);
        const seatCount = await openShow(page, movie, day, show);
        const hall = identifyHall(halls, seatCount);
        const seats = await chooseSeats(page, seatsWanted);
        // Atmos (or --prefer) wins, but only while it still has good seats: score <= 0.3 means
        // within about 3 rows of the sweet spot (2/3 back) and near the centre.
        const rank = hallRank(halls, hall) - (isPreferred(show) && seats && seats.score <= 0.3 ? 100 : 0);
        results.push({ show, hall, seats, rank });
        log(`   ${show.cinema} ${show.time.padEnd(8)} ${show.format.padEnd(6)} ${hall.padEnd(7)} ${String(seatCount).padStart(3)} seats  ` +
            (seats ? `best: ${seats.seats.join(' ')} (score ${seats.score.toFixed(2)})` : `no ${seatsWanted} adjacent free seats`));
      }
      const ok = results.filter((r) => r.seats);
      if (!ok.length) throw new Error(`No show has ${seatsWanted} adjacent free seats; pick by hand in the browser.`);
      // Preferred hall first, then better seats; earlier show wins a tie.
      ok.sort((a, b) => a.rank - b.rank || a.seats.score - b.seats.score);
      pick = ok[0];
    }
    log(`\nSelected: ${movie.title} · ${day.date} · ${pick.show.cinema} ${pick.hall ? `${pick.hall} · ` : ''}${pick.show.time} ${pick.show.format}`);

    // Open the chosen show (fresh, since seats may have gone while comparing) and pick seats.
    await openShow(page, movie, day, pick.show);
    const choice = await chooseSeats(page, seatsWanted);
    if (!choice) throw new Error(`Could not find ${seatsWanted} adjacent free seats; pick them by hand in the browser.`);
    log(`Best ${seatsWanted} adjacent seats: ${choice.seats.join(', ')} (row ${choice.row})`);
    if (dryRun) { log('Dry run: not clicking seats. Done.'); return; }

    await clickSeats(page);
    keepOpen = true;
    const buy = page.locator('button.btn-main-new', { hasText: 'Buy Now' }).first();
    if (await buy.isEnabled()) { await buy.click(); await page.waitForTimeout(3000); }
    // If the site asks to sign in at this point, fill it in and continue.
    if (await page.locator('.modal.show input[type="password"]').count()) {
      const form = page.locator('.modal.show').last();
      await form.locator('input[placeholder="Enter email"]').fill(process.env.SITE_EMAIL || '');
      await form.locator('input[type="password"]').fill(process.env.SITE_PASSWORD || '');
      if (process.env.SITE_EMAIL) { await form.getByRole('button', { name: 'Sign In', exact: true }).click(); await page.waitForTimeout(3000); }
    }
    log('\n✅ Seats picked and sent to checkout.');
    log('👉 Finish in the browser window: check the seats and price, then pay.');
    log('   Seats are only held for a few minutes. Close the browser when you are done.');
    notify('Seats picked', 'Finish sign-in and payment in the open browser window.');
    await new Promise((res) => ctx.on('close', res));
  } catch (e) {
    log('\n❌ ' + e.message.split('\n')[0]);
    if (!dryRun) {
      keepOpen = true;
      log('The browser stays open so you can finish by hand. Close it when done.');
      await new Promise((res) => ctx.on('close', res));
    }
  } finally {
    if (!keepOpen || dryRun) await ctx.close().catch(() => {});
  }
}

// With credentials in .env: sign in quietly and check it worked. Without: open a window to sign in by hand.
async function login() {
  const auto = process.env.SITE_EMAIL && process.env.SITE_PASSWORD;
  const { ctx, page } = await openBrowser({ headed: !auto });
  await go(page, '/');
  if (auto) {
    const ok = await ensureSignedIn(page);
    await ctx.close();
    if (!ok) process.exitCode = 1;
    return;
  }
  log('Sign in in the browser window. Your login is kept in .browser-profile/ for later bookings.');
  log('Close the window when you are done.');
  await new Promise((res) => ctx.on('close', res));
}

// ---------- main ----------
const commands = { status, watch, book, login, alert };
if (!commands[cmd]) {
  log(`Showtime watcher

  node watcher.mjs status                 Show release info and all showtimes
  node watcher.mjs watch [--every 10]     Check every N minutes; notify when booking opens
                         [--auto-book]    ...and then start booking right away
  node watcher.mjs book  [--date 2026-12-31] [--cinema "<name>"] [--time "07:00 PM"]
                         [--format IMAX] [--prefer atmos] [--hall "Audi 2, Audi 1"] [--after "4 PM"] [--before "7 PM"]
                         [--seats 2] [--dry-run]
                                          Pick the show and seats, then stop at checkout for you to pay
  node watcher.mjs login                  Sign in (uses SITE_EMAIL/SITE_PASSWORD from .env if present)
  node watcher.mjs alert [--test]         Check once; send a phone alert via ntfy (NTFY_TOPIC) if open

  Common options: --movie "<title>"  --city "<city>"  --json
  Settings: SITE_URL, MOVIE_TITLE, CITY_NAME (in .env or the environment)`);
} else if (!SITE || !MOVIE || !CITY) {
  log('Set SITE_URL, MOVIE_TITLE and CITY_NAME in .env (or the environment) first.');
  process.exitCode = 1;
} else {
  await commands[cmd]();
}
