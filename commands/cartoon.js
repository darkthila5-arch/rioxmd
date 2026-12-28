// Sri Lanka newspaper cartoons: Lankadeepa, Divaina, Dinamina, Mawbima.
// This is a SEPARATE feature from the news module (commands/news.js): different commands, different storage keys,
// different chats can be subscribed to news and cartoons independently.
//   .cartoon [lankadeepa|divaina|dinamina|mawbima]     latest cartoon strips
//   .cartoonon [sources]    auto-post new cartoons to THIS chat (owner only; run it inside a group)
//   .cartoonadd <group link | channel link | jid> [sources]   add a group or WhatsApp channel from anywhere
//   .cartoonoff   .cartoondel <target>   .cartoonlist
// The bot checks each paper's cartoon page every few minutes and posts every NEW strip (picture + title + link) to the chats you added.
// NOTE (2026-12-27):
//  - lankadeepa.lk: confirmed working against the site's real page source - matches cat-lead-title (today's 2
//    leads) and cat-item-title (the list below) headings specifically, so it's immune to the page-number
//    pagination links and the "Lead lesa story"/"Lesa story" placeholder alt text sitting next to them.
//  - divaina.lk: answers every direct request from this server with HTTP 403 (works fine from elsewhere) - not
//    something a better regex can fix.
//  - dinamina.lk / mawbima.lk: block direct fetches, and Google News has no real "cartoon" results for either, so
//    these two will mostly say "could not load" until a real way to reach them turns up.
// Env: CARTOON_POLL_MIN = minutes between checks (default 5)
import crypto from 'node:crypto';
import { PREFIX, TIMEZONE, sessions, sleep } from '../lib/config.js';
import { FOOTER_LINE, NO_FOOTER, cleanBrandText } from '../lib/brand.js';
import { getSetting, setSetting } from '../lib/storage.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const POLL_MS = Math.max(1, Number(process.env.CARTOON_POLL_MIN || 5)) * 60 * 1000;
const MAX_PER_CYCLE = 3; // never flood the chats: at most 3 new cartoons per source per check

const gnews = (site, extra = 'cartoon') => `https://news.google.com/rss/search?q=${encodeURIComponent(`site:${site} ${extra}`)}&hl=si&gl=LK&ceid=LK:si`;
// Obvious non-cartoon junk that can still match a loose "site: cartoon" search (seen in production: directory
// listings, random unrelated articles). Google News is only a last resort for sources with no real scraper, so
// anything that looks like this gets dropped rather than posted as if it were today's strip.
const JUNK_TITLE = /index of\b|directory listing|wp-content|wp-admin|page not found|not found\b|403 forbidden|404 error/i;

// Confirmed from the real page source (2026-12-27): each strip's <a href="/cartoon/<slug>/18-<id>"> wraps either
// <h2 class="cat-lead-title"> (today's 2 lead strips) or <h3 class="cat-item-title"> (the list below them) with
// the actual headline text; there is also a second, image-only <a> around the thumbnail (same link, no heading)
// which this skips by requiring the heading. Targeting the heading directly - instead of "whatever text is in the
// anchor" - also sidesteps the img alt text ("Lead lesa story", a placeholder, not a title) sitting next to it.
// The article page's <meta property="og:image"> turned out to be the site's generic logo, not the actual strip
// (confirmed: the bot posted that same logo for every cartoon), so the picture has to come from the listing page
// itself - it's right there as the <img> inside the same <article>, just in a different child <a> than the title
// for the non-lead items. Grabbing title + image together per <article> block, rather than per <a>, covers both.
function parseLankadeepa(page, base) {
  const out = [], seen = new Set();
  for (const b of page.matchAll(/<article class=["']cat-(?:lead-story|list-item)[^"']*["'][^>]*>([\s\S]*?)<\/article>/gi)) {
    const block = b[1];
    const hrefM = block.match(/<a[^>]+href=["']([^"']*\/cartoon\/[^"'?#]+)["']/i);
    const titleM = block.match(/<h[23][^>]+class=["'][^"']*cat-(?:lead|item)-title[^"']*["'][^>]*>([\s\S]*?)<\/h[23]>/i);
    if (!hrefM || !titleM) continue;
    let link = dec(hrefM[1]).trim();
    if (link.startsWith('/')) link = new URL(link, base).toString();
    if (seen.has(link)) continue;
    const title = plain(titleM[1]);
    if (!title) continue;
    seen.add(link);
    const imgM = block.match(/<img[^>]+src=["']([^"']+)["']/i);
    let image = imgM ? dec(imgM[1]).trim() : '';
    if (image.startsWith('//')) image = `https:${image}`; else if (image.startsWith('/')) image = new URL(image, base).toString();
    out.push({ id: `l${Buffer.from(link).toString('base64url').slice(0, 48)}`, title, link, image });
  }
  return out;
}

// Confirmed from the real page source (2026-12-27): a WordPress/Soledad-theme category archive. Every strip sits
// in <article id="post-NNNNNN"> inside the main <ul class="penci-grid"> (both the single "featured" lead post and
// the ordinary grid posts share the exact same thumbnail markup: one <a data-bgset="IMAGE" class="penci-lazy
// penci-image-holder" href="LINK" title="TITLE">), so one small regex covers both. The same markup also appears in
// the sidebar widgets for unrelated articles ("latest news", "popular news"), so matches are scoped to the content
// between the grid's opening <ul> and the pagination button that follows it, not the whole page.
function parseDinamina(page, base) {
  const out = [], seen = new Set();
  const scope = (page.match(/<ul[^>]+class=["'][^"']*penci-grid[^"']*["'][^>]*>([\s\S]*?)<div class=["']penci-pagination/i) || [])[1] || page;
  for (const m of scope.matchAll(/<a\s+data-bgset=["']([^"']+)["']\s+class=["']penci-lazy penci-image-holder["'][^>]*href=["']([^"']+)["'][^>]*title=["']([^"']*)["']/gi)) {
    let image = dec(m[1]).trim();
    let link = dec(m[2]).trim();
    if (link.startsWith('/')) link = new URL(link, base).toString();
    if (image.startsWith('/')) image = new URL(image, base).toString();
    if (seen.has(link)) continue;
    seen.add(link);
    out.push({ id: `d${Buffer.from(link).toString('base64url').slice(0, 48)}`, title: plain(m[3]) || 'කාටූන්', link, image });
  }
  return out;
}

const SOURCES = {
  lankadeepa: { name: 'LANKADEEPA CARTOON', icon: '🖊️', feeds: [
    { html: 'https://www.lankadeepa.lk/cartoon/18', custom: parseLankadeepa },
    gnews('lankadeepa.lk')] },
  // divaina.lk answered every direct request with HTTP 403 in production (blocked for this server specifically -
  // my own test fetch of the same page worked fine, so it isn't a regex problem); kept here in case that changes.
  divaina: { name: 'DIVAINA CARTOON', icon: '🖌️', feeds: [
    { html: 'https://www.divaina.lk/cartoons', re: /<a[^>]+href=["']((?:https?:\/\/(?:www\.)?divaina\.lk)?\/cartoons\/[^"'?#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi, skip: /^\/cartoons\/?$/ },
    gnews('divaina.lk')] },
  dinamina: { name: 'DINAMINA CARTOON', icon: '🖍️', feeds: [
    { html: 'https://www.dinamina.lk/category/%e0%b6%9a%e0%b7%8f%e0%b6%a7%e0%b7%96%e0%b6%b1%e0%b7%8a/', custom: parseDinamina },
    gnews('dinamina.lk')] },
  // Could not be scraped directly from here (the site blocks automated fetches), and Google News has no real
  // "cartoon" results indexed for this domain - in practice this one rarely finds anything right now.
  mawbima: { name: 'MAWBIMA CARTOON', icon: '✏️', feeds: [gnews('mawbima.lk')] }
};
const ALL = Object.keys(SOURCES);

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const dec = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const plain = (s) => dec(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// Google News gets hit per source every poll cycle; back off for a while after a 429 - per search query, so one
// rate-limited source doesn't also block the other three until their own request actually fails.
const gnewsCooldown = new Map();
async function fetchText(url, ms = 15000) {
  const isGoogle = url.includes('news.google.com');
  if (isGoogle && Date.now() < (gnewsCooldown.get(url) || 0)) throw new Error('HTTP 429 (cached)');
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/rss+xml,application/xml,*/*', 'accept-language': 'en-US,en;q=0.9,si;q=0.8', referer: new URL(url).origin + '/' }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!res.ok) {
    if (isGoogle && res.status === 429) gnewsCooldown.set(url, Date.now() + 10 * 60 * 1000);
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}
function decodeGoogle(link) {
  const m = String(link).match(/news\.google\.com\/(?:rss\/)?articles\/([^?/]+)/);
  if (!m) return link;
  try { const u = Buffer.from(m[1], 'base64url').toString('latin1').match(/https?:\/\/[\x21-\x7e]+/); if (u) return u[0]; } catch { /* keep the Google link */ }
  return link;
}
// Cartoon strip names repeat every day ("කාටූනය", "සරදම්", ...), so the ID must come from the article's own
// link (unique per cartoon), never from the title text - unlike news.js this never filters out short titles.
function parseHtml(page, f) {
  const out = [], seen = new Set();
  for (const m of String(page).matchAll(f.re)) {
    let link = dec(m[1]).trim();
    if (link.startsWith('/')) link = new URL(link, f.html).toString();
    let path = link;
    try { path = new URL(link).pathname; } catch { /* keep as-is */ }
    if (f.skip && f.skip.test(path)) continue; // the bare category/listing page itself, not an actual strip
    const title = plain(m[2] || '');
    if (!title || seen.has(link)) continue;
    seen.add(link);
    out.push({ id: `l${Buffer.from(link).toString('base64url').slice(0, 48)}`, title, link, image: '' });
  }
  return out;
}
function parseFeed(xml) {
  const items = [];
  for (const m of String(xml).matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)) {
    const b = m[0];
    const get = (n) => { const r = b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i')); return r ? dec(r[1]).trim() : ''; };
    let title = plain(get('title')).replace(/\s+-\s+[^-]+$/, ''); // Google adds " - Publisher"
    let link = get('link') || (b.match(/<link[^>]+href=["']([^"']+)/i) || [])[1] || '';
    link = decodeGoogle(dec(link).trim());
    if (!title || !link) continue;
    if (JUNK_TITLE.test(title)) continue; // not an actual cartoon strip, just a page that happened to match the search
    const raw = get('description');
    const image = (raw.match(/<img[^>]+src=["']([^"']+)/i) || [])[1] || '';
    items.push({ id: `g${Buffer.from(link).toString('base64url').slice(0, 40)}`, title, link, image: /^https?:\/\//i.test(image) ? dec(image) : '' });
  }
  return items;
}

// Unlike news.js, this never "sticks" to whichever feed worked last: feed 0 is always the real scraper and the
// rest (Google News) are only a fallback for THIS cycle. Sticking to Google News once it ever answered is exactly
// how a working scraper permanently got replaced by unrelated search results in production - this self-heals instead.
const warned = new Set();
const feedUrl = (f) => (typeof f === 'string' ? f : f.html);
async function latest(key) {
  const feeds = SOURCES[key].feeds;
  const errs = [];
  for (let i = 0; i < feeds.length; i++) {
    const f = feeds[i], url = feedUrl(f);
    try {
      let body;
      try { body = await fetchText(url); }
      catch (err) { // the paper refuses this server: read the same page through the reader service
        if (typeof f === 'string' || url.includes('news.google.com')) throw err;
        const res = await fetch(`https://r.jina.ai/${url}`, { headers: { 'x-return-format': 'html' }, signal: AbortSignal.timeout(25000) });
        if (!res.ok) throw new Error(`${err?.message || err}, reader HTTP ${res.status}`);
        body = await res.text();
      }
      const items = typeof f === 'string' ? parseFeed(body) : f.custom ? f.custom(body, url) : parseHtml(body, f);
      if (items.length) return items.slice(0, 15);
      errs.push(`${url}: no stories`);
    } catch (err) { errs.push(`${url}: ${err?.message || err}`); }
    if (!warned.has(url)) { warned.add(url); console.log(`Cartoon: ${key} source skipped - ${errs[errs.length - 1]}`); }
  }
  throw new Error(errs.join(' | '));
}

const metaOf = (html, name) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i')) || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${name}["']`, 'i'));
  return m ? dec(m[1]).trim() : '';
};
// The listing page rarely shows the picture directly, so the strip's own page is opened for its og:image (the cartoon itself).
async function enrich(item) {
  if (item.image || item.link.includes('news.google.com')) return item;
  let html = '';
  try { html = await fetchText(item.link, 10000); } catch (err) { console.log(`Cartoon: could not open ${item.link} (${err?.message || err})`); }
  const image = html ? metaOf(html, 'og:image') : '';
  if (!image) console.log(`Cartoon: no og:image on ${item.link}${html ? '' : ' (page could not be opened)'}`);
  return { ...item, image };
}
// Picture CDNs (hirunews, lankadeepa, divaina...) commonly refuse hot-linked image requests with no Referer -
// it has to look like the browser came from the article page, or they 403 and the post goes out as text only.
async function imageBuffer(url, ref) {
  if (!url) return null;
  try {
    const headers = { 'user-agent': UA };
    if (ref) { try { headers.referer = new URL(ref).origin + '/'; } catch { /* ref wasn't a URL: no referer */ } }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) { console.log(`Cartoon: image download failed (HTTP ${res.status}) ${url}`); return null; }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length <= 1000 || buf.length >= 6 * 1048576) { console.log(`Cartoon: image wrong size (${buf.length} bytes) ${url}`); return null; }
    return buf;
  } catch (err) { console.log(`Cartoon: image download error (${err?.message || err}) ${url}`); return null; }
}

function stamp(now = new Date()) {
  const date = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: TIMEZONE }).format(now);
  const time = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TIMEZONE }).format(now);
  return `📅 ${date}  •  🕒 ${time}`;
}
function footerOf(t) {
  const f = t?.footer || {};
  const name = cleanBrandText(t?.name || '', 80), custom = cleanBrandText(f.custom || '', 120);
  const line = (x) => `> *${x}*`;
  if (f.mode === 'channel' && name) return { text: line(name), own: true };
  if (f.mode === 'both' && name) return { text: `${FOOTER_LINE}\n${line(name)}`, own: false };
  if (f.mode === 'custom' && custom) return { text: line(custom), own: true };
  return { text: FOOTER_LINE, own: false };
}
const captionOf = (key, it, footer = FOOTER_LINE) => [`${SOURCES[key].icon} *${SOURCES[key].name}*`, '', `*${clip(it.title, 150)}*`, `\n🔗 ${it.link}`, `\n${stamp()}`, `${footer}`].join('\n');

async function post(sock, jid, key, item, img, fo = footerOf(null)) {
  const own = (c) => (fo.own ? { ...c, [NO_FOOTER]: true } : c);
  const caption = captionOf(key, item, fo.text);
  try { await sock.sendMessage(jid, own(img ? { image: img, caption } : { text: caption })); }
  catch (err) { if (!img) throw err; await sock.sendMessage(jid, own({ text: caption })); }
}

/* ---------- targets (own storage, separate from news) ---------- */
const getTargets = (sid) => getSetting(sid, 'cartoonTargets', {});
function setTarget(sid, jid, keys, meta) {
  setSetting(sid, 'cartoonTargets', { ...getTargets(sid), [jid]: keys });
  const all = getSetting(sid, 'cartoonMeta', {}), old = all[jid] || {};
  setSetting(sid, 'cartoonMeta', { ...all, [jid]: { name: meta?.name || old.name || '', addedAt: old.addedAt || Date.now() } });
}
function removeTarget(sid, jid) {
  const t = { ...getTargets(sid) }; const had = jid in t; delete t[jid]; setSetting(sid, 'cartoonTargets', t);
  if (had) { const m = { ...getSetting(sid, 'cartoonMeta', {}) }; delete m[jid]; setSetting(sid, 'cartoonMeta', m); }
  return had;
}
const pickKeys = (args) => { const ks = args.map((a) => a.toLowerCase()).filter((a) => SOURCES[a]); return ks.length ? [...new Set(ks)] : ALL; };
const names = (keys) => keys.map((k) => SOURCES[k].name).join(', ');

async function resolveInfo(sock, raw) {
  const t = String(raw || '').trim();
  const nameOf = (m) => String(m?.name || m?.thread_metadata?.name?.text || '').slice(0, 80);
  if (/@newsletter$/.test(t)) { let name = ''; try { name = nameOf(await sock.newsletterMetadata('jid', t)); } catch { /* name stays empty */ } return { jid: t, kind: 'channel', name }; }
  if (/@g\.us$/.test(t)) { let name = ''; try { name = String((await sock.groupMetadata(t)).subject || '').slice(0, 80); } catch { /* name stays empty */ } return { jid: t, kind: 'group', name }; }
  const ch = t.match(/whatsapp\.com\/channel\/([\w-]+)/i);
  if (ch) { const m = await sock.newsletterMetadata('invite', ch[1]); return { jid: m.id, kind: 'channel', name: nameOf(m) }; }
  const gr = t.match(/chat\.whatsapp\.com\/([\w-]+)/i);
  if (gr) { const m = await sock.groupGetInviteInfo(gr[1]); return { jid: m.id, kind: 'group', name: String(m.subject || '').slice(0, 80) }; }
  return null;
}
async function resolveTarget(sock, raw) {
  const t = String(raw || '').trim();
  if (/@(g\.us|newsletter)$/.test(t)) return t;
  const ch = t.match(/whatsapp\.com\/channel\/([\w-]+)/i);
  if (ch) return (await sock.newsletterMetadata('invite', ch[1])).id;
  const gr = t.match(/chat\.whatsapp\.com\/([\w-]+)/i);
  if (gr) return (await sock.groupGetInviteInfo(gr[1])).id;
  return null;
}
async function chatMeta(sock, jid) {
  try {
    if (jid.endsWith('@newsletter')) { const m = await sock.newsletterMetadata('jid', jid); return { name: String(m?.name || m?.thread_metadata?.name?.text || '').slice(0, 80) }; }
    if (jid.endsWith('@g.us')) return { name: String((await sock.groupMetadata(jid)).subject || '').slice(0, 80) };
  } catch { /* no name: shown as the id */ }
  return { name: '' };
}
async function announce(sock, e) {
  const when = (ts) => {
    const d = new Date(ts);
    const date = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: TIMEZONE }).format(d);
    const time = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: TIMEZONE }).format(d);
    return `${date}  •  ${time}`;
  };
  const start = e.addedAt || Date.now();
  const end = e.until ? `${when(e.until)} (${e.days} day${e.days === 1 ? '' : 's'})` : 'No end date';
  const fo = footerOf(e);
  const text = ['✅ *Auto cartoons are ON*', '', `🎨 ${names(e.sources)}`, `🟢 Start: ${when(start)}`, `🔴 End: ${end}`, '', 'New cartoon strips are posted here by themselves.', '', fo.text].join('\n');
  await sock.sendMessage(e.jid, fo.own ? { text, [NO_FOOTER]: true } : { text });
}

/* ---------- admin targets (/admin -> Cartoon): a group or channel + the sources + a number of days + a footer ---------- */
// Same shape as news.js's admin targets, kept in its own '_cartoon' namespace so the two features never collide.
const DAY = 86400000;
const FOOTER_MODES = ['bot', 'channel', 'both', 'custom'];
const adminList = () => { const v = getSetting('_cartoon', 'adminTargets', []); return Array.isArray(v) ? v : []; };
const saveAdmin = (list) => setSetting('_cartoon', 'adminTargets', list);
const isExpired = (t, now = Date.now()) => Number(t.until) > 0 && Number(t.until) <= now;
function cleanSources(v) {
  const ks = (Array.isArray(v) ? v : []).map((x) => String(x).toLowerCase()).filter((x) => SOURCES[x]);
  if (!ks.length) throw new Error('Pick at least one cartoon source (Lankadeepa, Divaina, Dinamina or Mawbima).');
  return [...new Set(ks)];
}
function cleanFooter(mode, custom, name) {
  const m = FOOTER_MODES.includes(mode) ? mode : 'bot';
  const c = cleanBrandText(custom || '', 120);
  if (m === 'custom' && !c) throw new Error('Type the custom footer text.');
  if ((m === 'channel' || m === 'both') && !name) throw new Error('The name of this group / channel could not be read, so it cannot be used as the footer. Choose "Bot footer" or "Custom footer".');
  return { mode: m, custom: c };
}
function cleanDays(v) {
  if (v == null || v === '' || Number(v) === 0) return 0; // no end date
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1 || n > 3650) throw new Error('Days must be a whole number from 1 to 3650 (leave empty for no end).');
  return n;
}
const untilOf = (days) => (days ? Date.now() + days * DAY : 0);

// Every chat that gets cartoons: the ones added on the web page and the ones the owner added with .cartoonon / .cartoonadd.
function allTargets() {
  const now = Date.now(), out = adminList().map((t) => ({ ...t, origin: 'web', expired: isExpired(t, now) }));
  const taken = new Set(out.map((t) => statKey(t.sid, t.jid)));
  for (const sid of sessions.keys()) {
    const meta = getSetting(sid, 'cartoonMeta', {});
    for (const [jid, keys] of Object.entries(getTargets(sid))) {
      if (taken.has(statKey(sid, jid))) continue;
      out.push({ id: `c:${sid}:${jid}`, jid, kind: jid.endsWith('@newsletter') ? 'channel' : 'group', name: meta[jid]?.name || '', sid, sources: keys, footer: { mode: 'bot', custom: '' }, days: 0, until: 0, addedAt: meta[jid]?.addedAt || 0, origin: 'command', expired: false });
    }
  }
  return out;
}

/* ---------- live numbers: how many cartoons were posted to each chat (shown live on /admin -> Cartoon) ---------- */
const statKey = (sid, jid) => `${sid}|${jid}`;
const dayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const getStats = () => getSetting('_cartoon', 'stats', {});
function dropStats(sid, jid) { const all = { ...getStats() }; if (delete all[statKey(sid, jid)]) setSetting('_cartoon', 'stats', all); }
function noteStat(sid, jid, ok, text) {
  const all = { ...getStats() }, k = statKey(sid, jid), s = { ...(all[k] || {}) }, d = dayKey();
  if (ok) { s.total = (s.total || 0) + 1; s.today = s.day === d ? (s.today || 0) + 1 : 1; s.day = d; s.last = Date.now(); s.title = clip(text, 100); s.err = ''; }
  else { s.err = clip(text, 140); s.errAt = Date.now(); }
  all[k] = s; setSetting('_cartoon', 'stats', all);
}
function statView(sid, jid) {
  const s = getStats()[statKey(sid, jid)] || {};
  return { total: s.total || 0, today: s.day === dayKey() ? s.today || 0 : 0, last: s.last || 0, lastTitle: s.title || '', err: s.err || '', errAt: s.errAt || 0 };
}
let lastPollAt = 0;

/* ---------- poll loop ---------- */
let busy = false;
async function poll() {
  if (busy) return;
  busy = true;
  try {
    const wants = {}; // source -> [{ sock, sid, jid, t }]   (t = the admin target, with its footer; none for chats added by command)
    const taken = new Set();
    const now = Date.now();
    for (const t of adminList()) { // added in /admin -> Cartoon; stops by itself when the days are over
      if (isExpired(t, now)) continue;
      const rec = sessions.get(t.sid);
      if (!rec?.sock || rec.status !== 'connected') continue;
      taken.add(`${t.sid}|${t.jid}`);
      for (const k of t.sources || []) if (SOURCES[k]) (wants[k] ||= []).push({ sock: rec.sock, sid: t.sid, jid: t.jid, t });
    }
    for (const [sid, rec] of sessions) {
      if (!rec?.sock || rec.status !== 'connected') continue;
      for (const [jid, keys] of Object.entries(getTargets(sid))) {
        if (taken.has(`${sid}|${jid}`)) continue;
        for (const k of keys) (wants[k] ||= []).push({ sock: rec.sock, sid, jid });
      }
    }
    const seenAll = { ...getSetting('_cartoon', 'seen', {}) };
    let changed = false;
    for (const key of ALL) {
      let items;
      try { items = await latest(key); } catch (err) { console.error(`Cartoon ${key} failed:`, err?.message || err); continue; }
      const first = !seenAll[key]; // very first run: remember what exists, post nothing (no flood of old strips)
      const seen = new Set(seenAll[key] || []);
      const fresh = items.filter((i) => !seen.has(i.id));
      if (!fresh.length && !first) continue;
      for (const i of [...items].reverse()) seen.add(i.id);
      seenAll[key] = [...seen].slice(-100);
      changed = true;
      if (first || !wants[key]?.length) continue;
      for (const item of fresh.slice(0, MAX_PER_CYCLE).reverse()) { // oldest first
        const full = await enrich(item);
        const img = await imageBuffer(full.image, full.link);
        for (const t of wants[key]) {
          try { await post(t.sock, t.jid, key, full, img, footerOf(t.t)); noteStat(t.sid, t.jid, true, full.title); } catch (err) { console.error(`Cartoon post to ${t.jid} failed:`, err?.message || err); noteStat(t.sid, t.jid, false, err?.message || 'could not post'); }
          await sleep(1500); // slow and steady: bulk posting is what gets numbers banned
        }
      }
    }
    if (changed) setSetting('_cartoon', 'seen', seenAll);
  } catch (err) { console.error('Cartoon poll error:', err?.message || err); }
  finally { busy = false; lastPollAt = Date.now(); }
}
export const cartoonPollOnce = poll; // used by tests

/* ---------- admin API (mounted in lib/web.js, same pattern as commands/news.js) ---------- */
export function adminCartoonView() {
  const now = Date.now();
  const items = allTargets().map((t) => {
    const rec = sessions.get(t.sid);
    return { id: t.id, origin: t.origin, jid: t.jid, kind: t.kind, name: t.name || '', sid: t.sid, phone: rec?.phone || '', online: rec?.status === 'connected', sources: t.sources, footer: t.footer, days: t.days || 0, until: t.until || 0, expired: t.expired, addedAt: t.addedAt, stats: statView(t.sid, t.jid) };
  });
  return {
    ok: true, now, poll: { everyMin: Math.round(POLL_MS / 60000), last: lastPollAt },
    totals: { today: items.reduce((n, i) => n + i.stats.today, 0), total: items.reduce((n, i) => n + i.stats.total, 0) },
    sources: ALL.map((k) => ({ key: k, name: SOURCES[k].name, icon: SOURCES[k].icon })),
    items
  };
}
export async function adminCartoonAdd(b = {}) {
  const sid = String(b.sid || '');
  const rec = sessions.get(sid);
  if (!rec?.sock || rec.status !== 'connected') throw new Error('Choose a linked number that is online. That number posts the cartoons.');
  const raw = String(b.link || '').trim().slice(0, 300);
  if (!raw) throw new Error('Paste a WhatsApp group link, a channel link, or a jid.');
  let info = null;
  try { info = await resolveInfo(rec.sock, raw); } catch (err) { console.error('Cartoon admin resolve error:', err?.message || err); }
  if (!info) throw new Error('I could not read that. Use a WhatsApp group link, a channel link, or a jid ending in @g.us / @newsletter.');
  const sources = cleanSources(b.sources);
  const footer = cleanFooter(b.footer, b.custom, info.name);
  const days = cleanDays(b.days);
  const list = adminList();
  const old = list.find((t) => t.jid === info.jid && t.sid === sid); // same chat + same number: replace it (renew)
  const entry = { id: old?.id || crypto.randomBytes(5).toString('hex'), jid: info.jid, kind: info.kind, name: info.name, sid, sources, footer, days, until: untilOf(days), addedAt: Date.now() };
  saveAdmin(old ? list.map((t) => (t === old ? entry : t)) : [...list, entry]);
  dropStats(sid, info.jid); // a fresh start: the live counter begins at 0
  let notified = true, notifyError = '';
  try { await announce(rec.sock, entry); } catch (err) { notified = false; notifyError = clip(err?.message || err, 120); console.error('Cartoon admin announce error:', err?.message || err); }
  return { entry, renewed: !!old, notified, notifyError };
}
const parseCmdId = (id) => { const m = String(id).match(/^c:([\w-]{1,60}):(.+)$/); return m ? { sid: m[1], jid: m[2] } : null; };
export function adminCartoonUpdate(id, b = {}) {
  const c = parseCmdId(id);
  if (c) { // added with a command (.cartoonon / .cartoonadd)
    if (!(c.jid in getTargets(c.sid))) throw new Error('That chat is not in the list any more.');
    const keys = b.sources !== undefined ? cleanSources(b.sources) : getTargets(c.sid)[c.jid];
    if (b.footer === undefined && b.days === undefined) { // only the sources changed: stays a command chat
      setTarget(c.sid, c.jid, keys);
      return { jid: c.jid, name: getSetting(c.sid, 'cartoonMeta', {})[c.jid]?.name || '', sources: keys, days: 0, footer: { mode: 'bot' } };
    }
    // A footer or days was set: the chat becomes a normal admin chat (same number, same live counter) so the footer is really used.
    const name = getSetting(c.sid, 'cartoonMeta', {})[c.jid]?.name || '';
    const days = b.days !== undefined ? cleanDays(b.days) : 0;
    const footer = b.footer !== undefined ? cleanFooter(b.footer, b.custom, name) : { mode: 'bot', custom: '' };
    const entry = { id: crypto.randomBytes(5).toString('hex'), jid: c.jid, kind: c.jid.endsWith('@newsletter') ? 'channel' : 'group', name, sid: c.sid, sources: keys, footer, days, until: untilOf(days), addedAt: getSetting(c.sid, 'cartoonMeta', {})[c.jid]?.addedAt || Date.now() };
    saveAdmin([...adminList().filter((t) => !(t.jid === c.jid && t.sid === c.sid)), entry]);
    const t = { ...getTargets(c.sid) }; delete t[c.jid]; setSetting(c.sid, 'cartoonTargets', t); // the admin entry replaces it (stats are kept)
    return entry;
  }
  const list = adminList();
  const t = list.find((x) => x.id === String(id));
  if (!t) throw new Error('That chat is not in the list any more.');
  const next = { ...t };
  if (b.sources !== undefined) next.sources = cleanSources(b.sources);
  if (b.footer !== undefined) next.footer = cleanFooter(b.footer, b.custom ?? t.footer?.custom, t.name);
  if (b.days !== undefined) { next.days = cleanDays(b.days); next.until = untilOf(next.days); }
  saveAdmin(list.map((x) => (x === t ? next : x)));
  return next;
}
export function adminCartoonRemove(id) {
  const c = parseCmdId(id);
  if (c) {
    const name = getSetting(c.sid, 'cartoonMeta', {})[c.jid]?.name || '';
    return removeTarget(c.sid, c.jid) ? { jid: c.jid, name } : null;
  }
  const list = adminList();
  const t = list.find((x) => x.id === String(id));
  if (!t) return null;
  saveAdmin(list.filter((x) => x !== t));
  dropStats(t.sid, t.jid);
  return t;
}
if (!globalThis.__rioCartoonTimer) {
  globalThis.__rioCartoonTimer = true;
  setTimeout(() => { poll(); setInterval(poll, POLL_MS).unref?.(); }, 2 * 60 * 1000).unref?.();
}

/* ---------- commands ---------- */
// Each strip goes out as its own image card (picture + title + link), the same shape the auto-post uses -
// one message per strip rather than a single text block with bare links, so the actual cartoon is visible.
async function sendCards(sock, jid, reply, keys, n, showWhy = false) {
  let sent = 0;
  for (const k of keys) {
    try {
      const items = (await latest(k)).slice(0, n);
      if (!items.length) throw new Error('no stories');
      for (const item of items) {
        const full = await enrich(item);
        const img = await imageBuffer(full.image, full.link);
        await post(sock, jid, k, full, img);
        sent++;
        await sleep(800);
      }
    } catch (err) {
      const why = showWhy ? `\n_${clip(String(err?.message || err).replace(/https?:\/\/(www\.)?/g, '').split(' | ').map((x) => clip(x, 70)).join('\n'), 500)}_` : ''; // owner only: which address failed and why
      await reply(`${SOURCES[k].icon} *${SOURCES[k].name}*\n❌ Could not load right now.${why}`);
    }
  }
  if (!sent) await reply('❌ Could not load any cartoons right now.');
}

export default [
  { name: 'cartoon', aliases: ['lkcartoon'], react: '🎨', async run({ sock, jid, reply, args, isOwner }) { const ks = args.length ? pickKeys(args) : ALL; return sendCards(sock, jid, reply, ks, ks.length === 1 ? 3 : 1, isOwner); } },
  {
    name: 'cartoonon', adminOnly: true, owner: true, react: '🎨',
    async run({ sock, reply, sessionId, jid, args }) {
      const keys = pickKeys(args);
      setTarget(sessionId, jid, keys, await chatMeta(sock, jid));
      return reply(`✅ Auto cartoons are ON for this chat.\n🎨 ${names(keys)}\nNew strips are posted here by themselves (checked every ${Math.round(POLL_MS / 60000)} min).\nTurn off: ${PREFIX}cartoonoff`);
    }
  },
  {
    name: 'cartoonadd', adminOnly: true, owner: true, react: '➕',
    async run({ sock, reply, sessionId, args }) {
      if (!args[0]) return reply(`Usage: ${PREFIX}cartoonadd <group link | channel link | jid> [lankadeepa divaina dinamina mawbima]\nExample: ${PREFIX}cartoonadd https://whatsapp.com/channel/xxxx lankadeepa divaina`);
      let info = null;
      try { info = await resolveInfo(sock, args[0]); } catch (err) { console.error('cartoonadd resolve error:', err?.message || err); }
      if (!info) return reply('❌ I could not read that. Send a WhatsApp group link, a channel link, or a jid ending in @g.us / @newsletter.');
      const target = info.jid, keys = pickKeys(args.slice(1));
      setTarget(sessionId, target, keys, { name: info.name });
      let told = true;
      try { await announce(sock, { jid: target, sources: keys, footer: { mode: 'bot' } }); } catch (err) { told = false; console.error('cartoonadd announce error:', err?.message || err); }
      return reply(`✅ Added ${info.kind}${info.name ? ` *${info.name}*` : ''}:\n${target}\n🎨 ${names(keys)}\n${told ? '📨 The chat was told that cartoons are on.' : '⚠️ I could not send a message there. Check that this number is a member (groups) or an admin/owner (channels).'}`);
    }
  },
  {
    name: 'cartoonoff', adminOnly: true, owner: true, react: '🔕',
    async run({ reply, sessionId, jid }) { return reply(removeTarget(sessionId, jid) ? '🔕 Auto cartoons are OFF for this chat.' : 'ℹ️ Auto cartoons were not on for this chat.'); }
  },
  {
    name: 'cartoondel', adminOnly: true, owner: true, react: '➖',
    async run({ sock, reply, sessionId, args }) {
      let target = null;
      try { target = await resolveTarget(sock, args[0]); } catch { /* fall through */ }
      return reply(target && removeTarget(sessionId, target) ? `🔕 Removed:\n${target}` : `ℹ️ Not found. See ${PREFIX}cartoonlist`);
    }
  },
  {
    name: 'cartoonlist', adminOnly: true, owner: true, react: '📋',
    async run({ reply, sessionId }) {
      const t = Object.entries(getTargets(sessionId));
      if (!t.length) return reply(`📋 No chats yet.\nRun ${PREFIX}cartoonon inside a group, or ${PREFIX}cartoonadd <link>.`);
      return reply(`📋 *Auto cartoon chats*\n\n${t.map(([j, k], i) => `${i + 1}. ${j.endsWith('@newsletter') ? '📢' : '👥'} ${j}\n   ${names(k)}`).join('\n')}`);
    }
  }
];
