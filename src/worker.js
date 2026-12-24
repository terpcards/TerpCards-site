// Cloudflare Worker for the site.
//   /api/listings  ->  your active eBay listings as JSON (runs here, keys stay secret)
//   /api/ebay/connect, /api/ebay/callback -> the one-time eBay sign-in (see README)
//   /api/whatnot   ->  your next Whatnot shows, and whether you're live right now
//   /api/contact   ->  the contact form; emails the message to you
//   /api/img/...   ->  your listing photos, passed through from eBay (see ebayPhoto below)
//   /               ->  the front page, with your newest cards already in the HTML (lib/seo.js)
//   /cards, /cards/... -> category pages, built from your listings (lib/seo.js)
//   /sitemap.xml    ->  the list of pages for search engines
//   everything else ->  the static files in /public (served free, the Worker isn't involved)

import { EmailMessage } from 'cloudflare:email';
import { readConfig, fetchSellerData, fetchSports, checkListings, fetchItemsByLegacyId, sellerSearchUrl, feedbackProfileUrl, ConfigError } from '../lib/ebay.js';
import { signInUrl, finishSignIn, accountUsername, activeListings, soldListings, listingPhotos, withAccount, AccountError } from '../lib/ebay-account.js';
import { readSubmission, buildEmail, toMime, ContactError } from '../lib/contact.js';
import { readSell, buildSellEmail, toSellMime, MAX_TOTAL_BYTES } from '../lib/sell.js';
import { catalogFor, renderHome, renderCategory, renderSitemap } from '../lib/seo.js';
import { whatnotToken, fetchSchedule, refreshStats, summarizeStats, refreshOrderStats, orderSales } from '../lib/whatnot.js';

const FRESH_SECONDS = 900;          // a saved copy of your listings counts as fresh for 15 minutes
const STALE_LIMIT_MS = 24 * 3600e3; // if eBay is down, keep showing the last good list for up to a day
const LISTINGS_CRON = '*/10 * * * *'; // the listings schedule; must match "triggers" in wrangler.jsonc

// Kept in memory while Cloudflare keeps this Worker warm.
let memo = null;              // { body, savedAt }
const recentSends = new Map(); // visitor IP -> times they used the contact form recently
const recentSells = new Map(); // same, for the "Sell me your cards" form

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.hostname === 'www.terp.cards' || (url.hostname === 'terp.cards' && url.protocol === 'http:' && !url.pathname.startsWith('/api/'))) {
      return Response.redirect(`https://terp.cards${url.pathname}${url.search}`, 301);
    }
    if (url.pathname === '/' || url.pathname === '/sitemap.xml' || url.pathname === '/cards' || url.pathname.startsWith('/cards/')) {
      return seoPage(request, url, env, ctx);
    }

    if (url.pathname === '/api/listings') return listings(request, env, ctx);
    if (url.pathname === '/api/whatnot') return whatnot(request, env, ctx);
    if (url.pathname === '/api/contact') return contact(request, env);
    if (url.pathname === '/api/sell') return sell(request, env);
    if (url.pathname === '/api/ebay/connect') return ebayConnect(request, env);
    if (url.pathname === '/api/ebay/callback') return ebayCallback(request, env, ctx);
    if (url.pathname.startsWith('/api/img/')) return ebayPhoto(request, ctx);
    if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);

    return env.ASSETS.fetch(request);
  },

  // Runs on the schedules in wrangler.jsonc ("triggers"): every 10 minutes a fresh copy of your
  // listings, every 15 minutes the lifetime Whatnot stats. They run separately, so each one gets
  // Cloudflare's full per-run allowance of eBay and Whatnot requests.
  async scheduled(event, env, ctx) {
    if (event.cron === LISTINGS_CRON) {
      ctx.waitUntil(scheduledListings(env).catch((err) => console.error('[listings] scheduled refresh failed', err)));
    } else {
      ctx.waitUntil(updateWhatnotStats(env).catch((err) => console.error('[whatnot stats]', err)));
    }
  },
};

// ---------- Pages search engines can read ----------
// Built from the saved copy of your listings, never by waiting for eBay (unless there's no copy at all).

async function seoPage(request, url, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const isHome = url.pathname === '/';
  const send = (body, status = 200, type = 'text/html') => new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': status === 200 ? 'public, max-age=0, must-revalidate' : 'no-store' },
  });

  let catalog = null;
  try {
    const now = Date.now();
    let { copy } = await newestCopy(env, now);
    if (copy && now - copy.savedAt > STALE_LIMIT_MS) copy = null;
    if (!copy && !isHome) copy = await refreshListings(env, null);
    if (copy) catalog = catalogFor(copy);
  } catch (err) {
    console.error('[pages]', err);
  }

  if (isHome) {
    const page = await env.ASSETS.fetch(new Request(new URL('/', url)));
    if (!catalog || !page.ok) return page; // the plain page still works: app.js loads the cards
    const html = await page.text();
    try {
      return send(renderHome(html, catalog));
    } catch (err) {
      console.error('[pages] front page', err);
      return send(html);
    }
  }
  if (url.pathname === '/sitemap.xml') return send(renderSitemap(catalog), 200, 'application/xml');
  if (!catalog) return page('Cards are loading', 'The listings are unavailable for a moment. Please try again shortly.', 503);

  // One address per page: no trailing slash, no "?page=1".
  const path = url.pathname.replace(/\/+$/, '');
  const asked = url.searchParams.get('page');
  if (path !== url.pathname || asked === '1') {
    return Response.redirect(`${url.origin}${path}${asked && asked !== '1' ? `?page=${encodeURIComponent(asked)}` : ''}`, 301);
  }
  const html = renderCategory(catalog, path.slice('/cards'.length).replace(/^\//, ''), asked ? Number(asked) : 1);
  if (html) return send(html);
  // A page number past the end (cards sold): go to the category's first page.
  if (asked && renderCategory(catalog, path.slice('/cards'.length).replace(/^\//, ''), 1)) return Response.redirect(`${url.origin}${path}`, 302);
  return page('Page not found', "That page doesn't exist. All of my cards are at terp.cards/cards.", 404);
}

// ---------- Listing photos ----------
// Firefox's tracking protection (Strict mode, and Firefox on iPhone) blocks photos from eBay's
// image server when they're shown on another site. Passing them through here makes them come
// from terp.cards, so every browser shows them. Only eBay listing photos are passed through.

const PHOTO_PATH = /^\/api\/img\/(images\/g\/[A-Za-z0-9_~-]{6,40}\/s-l\d{2,4}\.(?:jpe?g|png|webp))$/i;
const PHOTO_MAX_AGE = 86400; // a day, in browsers and in Cloudflare's cache

async function ebayPhoto(request, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);
  const m = url.pathname.match(PHOTO_PATH);
  if (!m) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`${url.origin}${url.pathname}`, { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return request.method === 'HEAD' ? new Response(null, { status: hit.status, headers: hit.headers }) : hit;
    } catch (err) {
      console.error('[photo] cache read failed', err);
    }
  }

  let res;
  try {
    res = await fetch(`https://i.ebayimg.com/${m[1]}`, { cf: { cacheTtl: PHOTO_MAX_AGE, cacheEverything: true } });
  } catch (err) {
    console.error('[photo]', err);
    return new Response(null, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
  const type = res.headers.get('Content-Type') || '';
  if (!res.ok || !type.startsWith('image/')) {
    return new Response(null, { status: res.status === 404 ? 404 : 502, headers: { 'Cache-Control': 'no-store' } });
  }
  const photo = new Response(res.body, {
    headers: {
      'Content-Type': type,
      'Cache-Control': `public, max-age=${PHOTO_MAX_AGE}`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
  if (cache) ctx.waitUntil(cache.put(cacheKey, photo.clone()).catch((err) => console.error('[photo] cache write failed', err)));
  return request.method === 'HEAD' ? new Response(null, { headers: photo.headers }) : photo;
}

// ---------- Contact form ----------

const NOT_SET_UP = "The contact form isn't set up yet. Message me on X or Instagram instead.";
const SEND_FAILED = "Your message couldn't be sent right now. Message me on X or Instagram instead.";

async function contact(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });

  // Only accept submissions from this site's own page.
  const origin = request.headers.get('Origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return json({ error: 'Not allowed' }, 403);
  }

  if (!env.CONTACT_EMAIL || !env.CONTACT_FROM || !env.CONTACT_TO) {
    return json({ error: NOT_SET_UP, code: 'not_configured' }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Something went wrong with the form. Please try again.' }, 400);
  }

  try {
    const submission = readSubmission(body);
    if (submission.isBot) return json({ ok: true }); // looks like spam: accept quietly, send nothing

    // Soft limit: 5 messages per visitor per 10 minutes (per Worker instance).
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const times = (recentSends.get(ip) || []).filter((t) => now - t < 10 * 60e3);
    if (times.length >= 5) {
      return json({ error: "That's a lot of messages in a row. Please try again in a few minutes." }, 429);
    }
    if (recentSends.size > 5000) recentSends.clear();
    recentSends.set(ip, [...times, now]);

    const mail = buildEmail(submission, { siteHost: new URL(request.url).host, now: new Date(now) });
    const raw = toMime({
      from: env.CONTACT_FROM,
      fromName: 'TerpCards site',
      to: env.CONTACT_TO,
      replyTo: mail.replyTo,
      subject: mail.subject,
      text: mail.text,
      date: new Date(now),
    });
    await env.CONTACT_EMAIL.send(new EmailMessage(env.CONTACT_FROM, env.CONTACT_TO, raw));
    return json({ ok: true });
  } catch (err) {
    if (err instanceof ContactError) return json({ error: err.publicMessage }, err.status);
    console.error('[contact]', err);
    return json({ error: SEND_FAILED }, 502);
  }
}

// ---------- "Sell me your cards" form (photos and CSVs emailed to you) ----------

async function sell(request, env) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });

  const origin = request.headers.get('Origin');
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ error: 'Not allowed' }, 403);

  if (!env.CONTACT_EMAIL || !env.CONTACT_FROM || !env.CONTACT_TO) {
    return json({ error: NOT_SET_UP, code: 'not_configured' }, 503);
  }

  // Refuse oversized uploads before reading them (the files plus a little for the other fields).
  const length = Number(request.headers.get('Content-Length'));
  if (!Number.isFinite(length) || length > MAX_TOTAL_BYTES + 256 * 1024) {
    return json({ error: 'That upload is too big. Send fewer or smaller files (15 MB total).' }, 413);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: 'Something went wrong with the upload. Please try again.' }, 400);
  }

  try {
    const sub = await readSell(form);
    if (sub.isBot) return json({ ok: true });

    // Soft limit: 3 uploads per visitor per 10 minutes (per Worker instance).
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const now = Date.now();
    const times = (recentSells.get(ip) || []).filter((t) => now - t < 10 * 60e3);
    if (times.length >= 3) return json({ error: "That's a lot of uploads in a row. Please try again in a few minutes." }, 429);
    if (recentSells.size > 5000) recentSells.clear();
    recentSells.set(ip, [...times, now]);

    const mail = buildSellEmail(sub, { siteHost: new URL(request.url).host, now: new Date(now) });
    const raw = toSellMime({
      from: env.CONTACT_FROM,
      fromName: 'TerpCards site',
      to: env.CONTACT_TO,
      replyTo: sub.email,
      subject: mail.subject,
      text: mail.text,
      files: sub.files,
      date: new Date(now),
    });
    await env.CONTACT_EMAIL.send(new EmailMessage(env.CONTACT_FROM, env.CONTACT_TO, raw));
    return json({ ok: true });
  } catch (err) {
    if (err instanceof ContactError) return json({ error: err.publicMessage }, err.status);
    console.error('[sell]', err);
    return json({ error: SEND_FAILED }, 502);
  }
}

// ---------- eBay listings ----------
// Visitors never wait for eBay. Every 10 minutes a scheduled run (LISTINGS_CRON) gets your listings
// from eBay and saves the copy in Cloudflare KV, where every Cloudflare server can read it. A request
// answers from the newest copy, this server's own or the one in KV:
//   - under 15 minutes old: as it is
//   - up to an hour old (a scheduled run failed): as it is, and a fresh copy is fetched in the background
//   - older than that, or no copy at all: waits for eBay; if eBay is down, a copy up to a day old stands in
// Every copy carries the time it was fetched from eBay, and that time decides how fresh it is.
// Cache expiry is never trusted on its own.

const FRESH_MS = FRESH_SECONDS * 1000;
const SERVE_STALE_MS = 3600e3;   // up to an hour old: answer now, refresh in the background
const SHARED_CHECK_MS = 30e3;    // a server looks in KV for a newer copy at most this often
const RETRY_MS = 60e3;           // after starting a background refresh, wait this long before another
const LISTINGS_KEY = 'listings'; // the copy in KV; the time it was fetched is in its metadata
const SAVED_AT = 'X-Listings-Saved-At';
const LISTINGS_VERSION = 3; // 2: calculated shipping left out of direct lookups too. 3: each card's sport

let memoCheckedAt = 0;  // when this server last looked in KV
let refreshing = null;  // the eBay fetch this server is running right now, if any
let refreshTriedAt = 0; // when this server last started one

async function listings(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD' });
  }

  const now = Date.now();
  const { copy, source } = await newestCopy(env, now);
  const age = copy ? now - copy.savedAt : Infinity;

  if (age < FRESH_MS) return ok(copy.body, request, copy.savedAt, now, source);

  if (age < SERVE_STALE_MS) {
    // The scheduled run should have replaced this by now. Answer anyway, and fetch a fresh copy
    // after the response has gone out.
    if (!refreshing && now - refreshTriedAt > RETRY_MS) {
      ctx.waitUntil(refreshListings(env, copy).catch((err) => console.error('[listings]', err)));
    }
    return ok(copy.body, request, copy.savedAt, now, source);
  }

  try {
    const fresh = await refreshListings(env, copy);
    return ok(fresh.body, request, fresh.savedAt, Date.now(), 'ebay');
  } catch (err) {
    console.error('[listings]', err);
    // eBay failed: use the copy we have, if it's less than a day old.
    if (copy && age < STALE_LIMIT_MS) {
      return ok(copy.body, request, copy.savedAt, now, 'backup', { 'X-Listings-Stale': '1' });
    }
    const status = err instanceof ConfigError ? 500 : 502;
    return json(
      { error: err.publicMessage || 'Could not load listings right now.' },
      status,
      { 'Cache-Control': 'no-store' }
    );
  }
}

// The scheduled run (LISTINGS_CRON): a fresh copy every 10 minutes, so one is always waiting.
async function scheduledListings(env) {
  const saved = await readSavedCopy(env);
  const previous = [memo, saved].filter(Boolean).sort((a, b) => b.savedAt - a.savedAt)[0] || null;
  await refreshListings(env, previous);
}

// This server's copy, or the one in KV when that's newer.
async function newestCopy(env, now) {
  if (memo && now - memoCheckedAt < SHARED_CHECK_MS) return { copy: memo, source: 'memory' };
  const saved = await readSavedCopy(env);
  memoCheckedAt = now;
  if (saved && (!memo || saved.savedAt > memo.savedAt)) {
    memo = saved;
    return { copy: saved, source: 'shared' };
  }
  return { copy: memo, source: 'memory' };
}

async function readSavedCopy(env) {
  if (!env.WHATNOT_STATS) return null;
  try {
    const { value, metadata } = await env.WHATNOT_STATS.getWithMetadata(LISTINGS_KEY, { type: 'text', cacheTtl: 60 });
    const savedAt = Number(metadata && metadata.savedAt);
    return value && savedAt > 0 ? { body: value, savedAt } : null;
  } catch (err) {
    console.error('[listings] reading the saved copy failed', err);
    return null;
  }
}

// Gets a fresh copy from eBay and saves it, here and in KV. If this server is already fetching
// one, waits for that instead of asking eBay twice.
function refreshListings(env, previous) {
  if (!refreshing) {
    refreshTriedAt = Date.now();
    refreshing = fetchListings(env, previous, refreshTriedAt)
      .then(async (copy) => {
        if (!memo || copy.savedAt > memo.savedAt) memo = copy;
        if (env.WHATNOT_STATS) {
          try {
            await env.WHATNOT_STATS.put(LISTINGS_KEY, copy.body, { metadata: { savedAt: copy.savedAt } });
          } catch (err) {
            console.error('[listings] saving the copy failed', err);
          }
        }
        return copy;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

// Asks eBay. `previous` is the last copy, used to carry over cards eBay's search left out.
async function fetchListings(env, previous, now) {
  const cfg = readConfig(env);
  const fetched = await fetchSellerData(cfg);
  // With your eBay account connected, your account's own list decides what's for sale;
  // otherwise, cards eBay's search drops are checked one by one.
  const { listings: account, sold } = await readAccountListings(env, cfg, now, knownCards(fetched.items, previous));
  const { items, held } = account
    ? await mergeWithAccount(cfg, fetched.items, account, previous, now)
    : await holdOnToMissing(cfg, fetched.items, previous, now);
  // Popularity comes only from the account; cards carried over from an earlier copy drop it.
  if (!account) for (const i of items) delete i.popular;
  await addSports(cfg, items, previous);
  const feedback = fetched.feedback;
  const body = JSON.stringify({
    version: LISTINGS_VERSION,
    seller: cfg.seller,
    sellerUrl: sellerSearchUrl(cfg.seller),
    feedback: feedback ? { ...feedback, url: feedbackProfileUrl(cfg.seller) } : null,
    updatedAt: new Date(now).toISOString(),
    count: items.length,
    items,
    held, // cards eBay's search left out but that are still for sale: id -> when they went missing
    sold: publicSold(sold), // your last few sold cards: title, photo, sale price and link
  });
  return { body, savedAt: now };
}

// Marks each card with its sport, for the category pages. Runs last, so if eBay refuses (or the
// per-run request limit is reached) only this is missing, and the last copy's sports are used.
async function addSports(cfg, items, previous) {
  let sports = new Map();
  try {
    sports = await fetchSports(cfg);
  } catch (err) {
    console.error('[sports]', err);
  }
  let before = [];
  try {
    before = previous ? JSON.parse(previous.body).items || [] : [];
  } catch {}
  const earlier = new Map(before.map((i) => [i.id, i.sport]));
  for (const i of items) {
    const sport = sports.get(i.id) || i.sport || earlier.get(i.id);
    if (sport) i.sport = sport;
  }
}

// ---------- Whatnot schedule ----------
// Checked at most once a minute per Cloudflare location, so "live now" shows up quickly.
// If Whatnot can't be reached, the last good copy is used for up to a day (marked stale,
// so the page uses it for the schedule but doesn't claim you're live).

const WHATNOT_FRESH_MS = 60 * 1000;
let whatnotMemo = null; // { body, savedAt }

async function whatnot(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD' });
  }
  const token = whatnotToken(env);
  if (!token) return json({ error: 'not_configured' }, 503, { 'Cache-Control': 'no-store' });

  const now = Date.now();
  if (whatnotMemo && now - whatnotMemo.savedAt < WHATNOT_FRESH_MS) {
    return ok(whatnotMemo.body, request, whatnotMemo.savedAt, now, 'memory');
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(new URL('/api/whatnot', request.url).toString(), { method: 'GET' });
  let shared = null;
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      const savedAt = hit ? Number(hit.headers.get(SAVED_AT)) : 0;
      if (hit && savedAt > 0) shared = { body: await hit.text(), savedAt };
    } catch (err) {
      console.error('[whatnot] cache read failed', err);
    }
  }
  if (shared && now - shared.savedAt < WHATNOT_FRESH_MS) {
    if (!whatnotMemo || shared.savedAt > whatnotMemo.savedAt) whatnotMemo = shared;
    return ok(shared.body, request, shared.savedAt, now, 'shared');
  }

  try {
    const [schedule, stats] = await Promise.all([fetchSchedule(token, { now }), readWhatnotStats(env, ctx)]);
    const body = JSON.stringify({ ...schedule, stats, updatedAt: new Date(now).toISOString() });
    whatnotMemo = { body, savedAt: now };
    if (cache) {
      const copy = new Response(body, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, s-maxage=86400', [SAVED_AT]: String(now) },
      });
      ctx.waitUntil(cache.put(cacheKey, copy).catch((err) => console.error('[whatnot] cache write failed', err)));
    }
    return ok(body, request, now, now, 'whatnot');
  } catch (err) {
    console.error('[whatnot]', err);
    const backup = [whatnotMemo, shared].filter(Boolean).sort((a, b) => b.savedAt - a.savedAt)[0];
    if (backup && now - backup.savedAt < STALE_LIMIT_MS) {
      return ok(backup.body, request, backup.savedAt, now, 'backup', { 'X-Listings-Stale': '1' });
    }
    return json({ error: 'Could not reach Whatnot right now.' }, 502, { 'Cache-Control': 'no-store' });
  }
}

// ---------- Lifetime Whatnot stats ----------
// Saved in Cloudflare KV (the WHATNOT_STATS binding in wrangler.jsonc) and brought up to
// date by the scheduled run:
//   sales  - counted from your orders (back to your first show), see lib/whatnot.js
//   rating - the average of each show's viewer rating, from Whatnot's show stats
// The first count takes a few runs; each stat appears once it's fully counted.

const RATING_KEY = 'whatnot-stats';
const SALES_KEY = 'whatnot-orders';
let statsKickedAt = 0;

async function updateWhatnotStats(env) {
  const token = whatnotToken(env);
  if (!token || !env.WHATNOT_STATS) return;
  const kv = env.WHATNOT_STATS;
  // Kept under 50 calls in total, the per-run limit on Cloudflare's free plan.
  const [savedSales, savedRating] = await Promise.all([kv.get(SALES_KEY, 'json'), kv.get(RATING_KEY, 'json')]);
  const sales = await refreshOrderStats(token, savedSales, { maxRequests: 24 });
  await kv.put(SALES_KEY, JSON.stringify(sales));
  const rating = await refreshStats(token, savedRating, { maxRequests: 12 });
  await kv.put(RATING_KEY, JSON.stringify(rating));
  console.log(`[whatnot stats] sales ${orderSales(sales) ?? 'still counting'}, rating ${summarizeStats(rating).rating ?? '-'} (${Object.keys(rating.shows).length}/${rating.endedShows} shows checked)`);
}

// What the page shows. A stat stays hidden until it's fully counted, so a half-finished
// first run never shows a low number.
async function readWhatnotStats(env, ctx) {
  if (!env.WHATNOT_STATS) return null;
  let savedSales = null;
  let savedRating = null;
  try {
    [savedSales, savedRating] = await Promise.all([env.WHATNOT_STATS.get(SALES_KEY, 'json'), env.WHATNOT_STATS.get(RATING_KEY, 'json')]);
  } catch (err) {
    console.error('[whatnot stats] read failed', err);
    return null;
  }
  // Not finished yet (or never run): nudge it along now instead of waiting for the next scheduled run.
  if ((!savedSales?.complete || !savedRating?.complete) && Date.now() - statsKickedAt > 10 * 60e3) {
    statsKickedAt = Date.now();
    ctx.waitUntil(updateWhatnotStats(env).catch((err) => console.error('[whatnot stats]', err)));
  }
  const sales = orderSales(savedSales);
  const r = summarizeStats(savedRating);
  const rating = r.complete && r.rating != null ? Math.round(r.rating * 100) / 100 : null;
  if (!(sales > 0) && rating == null) return null;
  return { sales: sales > 0 ? sales : null, rating };
}

// eBay's search sometimes leaves out listings that are still for sale, especially while you're
// listing or editing. Any card from the last saved copy that's missing now is looked up on its
// own: it stays if it's still for sale and comes off once eBay says it sold or ended.
const MAX_LOOKUPS = 25;               // per refresh, to stay well inside Cloudflare's limits
const HOLD_UNCONFIRMED_MS = 6 * 3600e3; // if eBay won't say either way, keep a card at most 6 hours

async function holdOnToMissing(cfg, items, previous, now) {
  let before;
  try {
    before = previous ? JSON.parse(previous.body) : null;
  } catch {
    before = null;
  }
  const have = new Set(items.map((i) => i.id));
  const missing = (before?.items || []).filter(
    (i) => !have.has(i.id) && !(i.isAuction && i.endsAt && Date.parse(i.endsAt) <= now) // ended auctions just go
  );
  if (!missing.length) return { items, held: {} };

  const status = await checkListings(cfg, missing.slice(0, MAX_LOOKUPS).map((i) => i.id), { now }).catch(() => new Map());
  const heldBefore = before.held || {};
  const kept = [];
  const held = {};
  for (const item of missing) {
    const since = heldBefore[item.id] || now;
    const state = status.get(item.id) || 'unknown';
    if (state === 'gone') continue;
    if (state === 'unknown' && now - since > HOLD_UNCONFIRMED_MS) continue;
    kept.push(item);
    held[item.id] = since;
  }
  if (kept.length) console.log(`[listings] kept ${kept.length} card(s) eBay's search left out, still for sale`);
  const newest = (a, b) => (Date.parse(b.listedAt || 0) || 0) - (Date.parse(a.listedAt || 0) || 0);
  return { items: [...items, ...kept].sort(newest), held };
}

// ---------- Your eBay account (optional, one-time sign-in) ----------
// Saved in the same Cloudflare KV storage as the Whatnot stats (the WHATNOT_STATS binding).

const ACCOUNT_KEY = 'ebay-account';
const STATE_PREFIX = 'ebay-signin-state:';
const RENEW_WARNING_MS = 30 * 864e5; // email you a month before the sign-in runs out

function page(title, message, status = 200) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>` +
      `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121417;color:#F2F4F6;font:17px/1.5 system-ui,sans-serif}main{max-width:34rem;padding:2rem}h1{font-size:1.6rem;margin:0 0 .5rem}a{color:#fff}</style></head>` +
      `<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/">Back to the site</a></p></main></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

// Step 1: send you to eBay to approve. Anyone can open this link, but the sign-in is only saved
// if it's the eBay account in EBAY_SELLER (checked in step 2).
async function ebayConnect(request, env) {
  let cfg;
  try {
    cfg = readConfig(env);
  } catch {
    return page('eBay keys missing', 'Add your eBay keys in Cloudflare first (README step 4).', 500);
  }
  const runame = (env.EBAY_RUNAME || '').trim();
  if (!runame) return page('Almost there', 'Add your eBay RuName to EBAY_RUNAME in wrangler.jsonc, push, then open this link again.', 500);
  if (!env.WHATNOT_STATS) return page('Storage missing', 'The site needs its Cloudflare KV storage (the WHATNOT_STATS binding in wrangler.jsonc).', 500);
  const state = crypto.randomUUID();
  await env.WHATNOT_STATS.put(STATE_PREFIX + state, '1', { expirationTtl: 600 });
  return Response.redirect(signInUrl(cfg, runame, state), 302);
}

// Step 2: eBay sends you back here after you approve (or decline).
async function ebayCallback(request, env, ctx) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') || '';
  if (!code) return page('Not connected', 'eBay sign-in was cancelled, so nothing changed. You can try again any time.');
  if (!env.WHATNOT_STATS || !(await env.WHATNOT_STATS.get(STATE_PREFIX + state))) {
    return page('Link expired', 'That sign-in link expired or was already used. Open /api/ebay/connect again.', 400);
  }
  await env.WHATNOT_STATS.delete(STATE_PREFIX + state);
  try {
    const cfg = readConfig(env);
    const account = await finishSignIn(cfg, (env.EBAY_RUNAME || '').trim(), code);
    const user = await accountUsername(account.accessToken);
    if (!user || user.toLowerCase() !== cfg.seller.toLowerCase()) {
      return page('Wrong eBay account', `You signed in as ${user || 'an unknown account'}, but this site is set up for ${cfg.seller}. Nothing was saved.`, 403);
    }
    await env.WHATNOT_STATS.put(ACCOUNT_KEY, JSON.stringify({ ...account, user }));
    ctx.waitUntil(refreshListings(env, memo).catch((err) => console.error('[listings]', err))); // a fresh copy that uses the account
    return page('eBay connected', `The site now reads your listings straight from your ${user} account. It shows up within 15 minutes, and the "Most popular" sort appears once it does.`);
  } catch (err) {
    console.error('[ebay sign-in]', err);
    return page('Something went wrong', "eBay didn't finish the sign-in. Try /api/ebay/connect again in a minute.", 502);
  }
}

// Your active listings and their watcher counts, or null if the account isn't connected or eBay didn't answer.
async function readAccountListings(env, cfg, now, known = new Map()) {
  if (!env.WHATNOT_STATS) return { listings: null, sold: null };
  const history = await readSoldHistory(env);
  const kept = history ? history.items : null;
  let saved;
  try {
    saved = await env.WHATNOT_STATS.get(ACCOUNT_KEY, 'json');
  } catch {
    return { listings: null, sold: kept };
  }
  if (!saved || !saved.refreshToken || saved.broken) return { listings: null, sold: kept };
  // Once the sold list is filled in, only the days since the last check need asking about.
  const days = history && history.items.length >= SOLD_SHOWN && now - history.checkedAt < 50 * 864e5
    && history.items.every((s) => s.price)
    ? (now - history.checkedAt) / 864e5 + 1
    : 60;
  try {
    const { result, account, changed } = await withAccount(cfg, saved, async (token) => {
      const active = await activeListings(token);
      let sold = null;
      let photos = new Map();
      try {
        sold = await soldListings(token, { days });
        // Sold cards with no photo yet get theirs from the listing, a few per refresh.
        photos = await listingPhotos(token, needPhotos(history, sold, known));
      } catch (err) {
        console.error('[ebay sold]', err); // the sold row just waits for the next refresh
      }
      return { active, sold, photos };
    }, { now });
    if (changed) await env.WHATNOT_STATS.put(ACCOUNT_KEY, JSON.stringify(account));
    if (account.refreshExpiresAt && account.refreshExpiresAt - now < RENEW_WARNING_MS) {
      await alertOnce(env, 'ebay-renew', 'TerpCards site: renew the eBay sign-in',
        `The site's eBay sign-in runs out on ${new Date(account.refreshExpiresAt).toDateString()}. Open https://terp.cards/api/ebay/connect and sign in again to keep the "Most popular" sort and the account listing check working.`);
    }
    const sold = result.sold && result.active.complete
      ? await saveSold(env, history, result.sold, result.active.watch, known, result.photos, now)
      : kept;
    return { listings: result.active.complete ? result.active : null, sold };
  } catch (err) {
    console.error('[ebay account]', err);
    if (err instanceof AccountError && err.needsSignIn) {
      await env.WHATNOT_STATS.put(ACCOUNT_KEY, JSON.stringify({ ...saved, broken: err.message }));
      await alertOnce(env, 'ebay-signin', 'TerpCards site: sign in to eBay again',
        `The site's eBay sign-in stopped working (${err.message}). Open https://terp.cards/api/ebay/connect and sign in again. Until then, listings still show, without the "Most popular" sort.`);
    }
    return { listings: null, sold: kept };
  }
}

// ---------- Recently sold ----------
// Your last 24 sold cards, kept in KV so the row stays full even after eBay's 60-day sold list
// moves on. The page gets each card's title, photo, sale price and eBay link: no dates, and
// nothing about buyers.

const SOLD_KEY = 'ebay-sold';
const SOLD_SHOWN = 24;

async function readSoldHistory(env) {
  try {
    const v = await env.WHATNOT_STATS.get(SOLD_KEY, 'json');
    return v && Array.isArray(v.items) ? v : null;
  } catch {
    return null;
  }
}

// Titles and photos of cards that were for sale on the site, by eBay listing number, so a card
// that just sold keeps the same photo it had in the grid.
function knownCards(items, previous) {
  const known = new Map();
  let before = [];
  try {
    before = previous ? JSON.parse(previous.body).items || [] : [];
  } catch {}
  for (const i of [...before, ...items]) {
    const id = String(i.id || '').split('|')[1];
    if (id) known.set(id, { title: i.title, image: i.image });
  }
  return known;
}

const SOLD_PHOTO_LOOKUPS = 6; // per refresh, to stay well inside Cloudflare's limits

// Which of the cards headed for the row have no photo from the grid, the saved row or eBay's sold list.
function needPhotos(history, fresh, known) {
  const kept = new Map((history?.items || []).map((s) => [s.id, s]));
  const ids = new Set();
  for (const s of [...fresh, ...kept.values()]) {
    if (ids.size >= SOLD_PHOTO_LOOKUPS) break;
    if (!known.get(s.id)?.image && !kept.get(s.id)?.image && !s.image) ids.add(s.id);
  }
  return [...ids];
}

async function saveSold(env, history, fresh, active, known, photos, now) {
  const byId = new Map((history?.items || []).map((s) => [s.id, s]));
  for (const s of fresh) {
    const k = known.get(s.id);
    const old = byId.get(s.id);
    byId.set(s.id, {
      id: s.id,
      title: s.title || k?.title || old?.title || null,
      image: k?.image || old?.image || photos.get(s.id) || s.image || null,
      soldAt: s.soldAt || old?.soldAt || now,
      price: s.price || old?.price || null,
    });
  }
  // Cards already in the row that were saved without a photo
  for (const [id, url] of photos) {
    const s = byId.get(id);
    if (s && !s.image) byId.set(id, { ...s, image: url });
  }
  const items = [...byId.values()]
    .filter((s) => s.title && !active.has(s.id)) // a cancelled sale that went back up for sale isn't sold
    .sort((a, b) => b.soldAt - a.soldAt)
    .slice(0, SOLD_SHOWN);
  const same = history && JSON.stringify(history.items) === JSON.stringify(items);
  // Saved when it changes, and at least daily so the next check knows how far back to ask.
  if (!same || now - history.checkedAt > 864e5) {
    try {
      await env.WHATNOT_STATS.put(SOLD_KEY, JSON.stringify({ checkedAt: now, items }));
    } catch (err) {
      console.error('[ebay sold] save failed', err);
    }
  }
  return items;
}

const publicSold = (list) =>
  (list || []).map(({ id, title, image, price }) => ({ id, title, image: image || null, price: price || null, url: `https://www.ebay.com/itm/${id}` }));

// Search results, corrected by your account's own list:
//   - anything not in your account's active list is dropped (it sold or ended)
//   - anything in your account but missing from search is added, from the last saved copy or
//     looked up by its listing number
//   - each card gets a "popular" position (1 = most watched); the watcher counts themselves stay here
async function mergeWithAccount(cfg, searchItems, account, previous, now) {
  const legacyId = (id) => String(id).split('|')[1] || String(id);
  const watch = account.watch;
  const fromSearch = searchItems.filter((i) => watch.has(legacyId(i.id)));
  const have = new Set(fromSearch.map((i) => legacyId(i.id)));

  let before = [];
  try {
    // Copies saved before the shipping fix may carry estimated shipping; those cards are looked up again.
    const body = previous ? JSON.parse(previous.body) : null;
    before = body && body.version >= LISTINGS_VERSION ? body.items || [] : [];
  } catch {}
  const earlier = new Map(before.map((i) => [legacyId(i.id), i]));
  const added = [];
  const lookup = [];
  for (const id of watch.keys()) {
    if (have.has(id)) continue;
    const prev = earlier.get(id);
    if (prev && !(prev.isAuction && prev.endsAt && Date.parse(prev.endsAt) <= now)) added.push(prev);
    else lookup.push(id);
  }
  added.push(...(await fetchItemsByLegacyId(cfg, lookup.slice(0, MAX_LOOKUPS), { now })));

  const newest = (a, b) => (Date.parse(b.listedAt || 0) || 0) - (Date.parse(a.listedAt || 0) || 0);
  const items = [...fromSearch, ...added].map((i) => ({ ...i })).sort(newest);
  const watchers = (i) => watch.get(legacyId(i.id)) || 0;
  [...items].sort((a, b) => watchers(b) - watchers(a) || newest(a, b)).forEach((i, n) => { i.popular = n + 1; });
  if (added.length) console.log(`[listings] added ${added.length} active listing(s) eBay's search left out`);
  return { items, held: {} };
}

// Emails you about something that needs your attention, at most once a week per topic.
async function alertOnce(env, topic, subject, text) {
  try {
    if (!env.WHATNOT_STATS || !env.CONTACT_EMAIL || !env.CONTACT_FROM || !env.CONTACT_TO) return;
    const key = `alert:${topic}`;
    if (await env.WHATNOT_STATS.get(key)) return;
    await env.WHATNOT_STATS.put(key, new Date().toISOString(), { expirationTtl: 7 * 86400 });
    const raw = toMime({ from: env.CONTACT_FROM, fromName: 'TerpCards site', to: env.CONTACT_TO, subject, text });
    await env.CONTACT_EMAIL.send(new EmailMessage(env.CONTACT_FROM, env.CONTACT_TO, raw));
  } catch (err) {
    console.error('[alert]', err);
  }
}

// Browsers always come back to the Worker (no-cache); the Worker decides how fresh to be.
// X-Listings-Source and X-Listings-Age say where a copy came from and how old it is.
function ok(body, request, savedAt, now, source, extra = {}) {
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Listings-Source': source,
      'X-Listings-Age': String(Math.max(0, Math.round((now - savedAt) / 1000))),
      ...extra,
    },
  });
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}
