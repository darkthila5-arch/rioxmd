// What the bot puts on a command message: an emoji reaction, a sticker, or both.
// Each number picks it in the web settings ("Command reaction"): 'emoji' (default), 'sticker' or 'both'.
//
// WhatsApp cannot react with a sticker, so "sticker" = the bot sends the emoji as a sticker, quoted on the command message.
// The sticker is Google's Noto emoji (animated WebP when it exists, otherwise the still picture), downloaded once and kept in memory.
// If reactpack/ (or .addreact) holds stickers, a random one of those is sent instead of the emoji sticker.
// If the sticker cannot be made (no internet to that host, ffmpeg missing...), the plain emoji reaction is used instead, so nothing breaks.
import { proto } from '@whiskeysockets/baileys';
import { BOT_NAME } from './config.js';
import { DEFAULT_FOOTER, applyBrand } from './brand.js';
import { getSetting } from './storage.js';
import { react } from './card.js';
import { addStickerMeta, imageToSticker } from './stickers.js';
import { randomPackSticker } from './reactpack.js';

// Real sticker reaction (the sticker shows on the command message like an emoji reaction). Needs Baileys 7.x, which can send
// `association: { type: 'STICKER_ANNOTATION', parent: key }`. On Baileys 6.x this is false and the sticker is sent as a reply instead.
export const NATIVE_STICKER_REACT = !!proto?.MessageAssociation?.AssociationType?.STICKER_ANNOTATION && process.env.NATIVE_STICKER_REACT !== 'off';

export const CMD_REACT_MODES = ['emoji', 'sticker', 'both'];
export const getCmdReactMode = (sid) => { const v = getSetting(sid, 'cmdReact', 'emoji'); return CMD_REACT_MODES.includes(v) ? v : 'emoji'; };

const MAX_BYTES = 900 * 1024;     // WhatsApp's limit for an animated sticker is about 1 MB
const CACHE_MAX = 200;
const cache = new Map();          // emoji -> WebP buffer (or null when it cannot be made, so we do not keep retrying)
const failedAt = new Map();

// "😍" -> "1f60d", "❤️" -> "2764" (the animated files are named without the FE0F variation selector)
const hex = (emoji, keepFe0f) => Array.from(emoji).map((c) => c.codePointAt(0)).filter((cp) => keepFe0f || cp !== 0xfe0f).map((cp) => cp.toString(16)).join('_');

async function download(url, host) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.hostname !== host) throw new Error('bad url');
  const res = await fetch(u, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`image ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > 3 * 1024 * 1024) throw new Error('image size');
  return buf;
}

async function makeSticker(sock, emoji) {
  const meta = { name: applyBrand(sock, BOT_NAME), author: applyBrand(sock, DEFAULT_FOOTER) };
  const code = hex(emoji, false);
  try { // 1) animated Noto emoji
    const webp = await download(`https://fonts.gstatic.com/s/e/notoemoji/latest/${code}/512.webp`, 'fonts.gstatic.com');
    const out = addStickerMeta(webp, meta);
    if (out.length <= MAX_BYTES) return out;
  } catch { /* try the still picture */ }
  const png = await download(`https://raw.githubusercontent.com/googlefonts/noto-emoji/main/png/512/emoji_u${code}.png`, 'raw.githubusercontent.com'); // 2) still picture -> sticker
  return imageToSticker(png, meta);
}

async function stickerFor(sock, emoji) {
  if (cache.has(emoji)) return cache.get(emoji);
  if (Date.now() - (failedAt.get(emoji) || 0) < 10 * 60 * 1000) return null; // failed a moment ago: do not hammer the host
  try {
    const buf = await makeSticker(sock, emoji);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(emoji, buf);
    return buf;
  } catch (err) {
    failedAt.set(emoji, Date.now());
    console.error('Command sticker error:', err?.message || err);
    return null;
  }
}

// Called by the router for the normal "command received" reaction. Never throws.
export async function reactCommand(sock, jid, msg, emoji, sessionId) {
  const mode = getCmdReactMode(sessionId);
  if (mode === 'emoji') return react(sock, jid, msg.key, emoji);
  if (mode === 'both') react(sock, jid, msg.key, emoji);
  const sticker = randomPackSticker() || await stickerFor(sock, emoji); // own pack first (reactpack/ + .addreact), Noto emoji if the pack is empty
  if (!sticker) { if (mode === 'sticker') react(sock, jid, msg.key, emoji); return; } // no sticker possible: fall back to the emoji
  try {
    if (NATIVE_STICKER_REACT) await sock.sendMessage(jid, { sticker, association: { type: 'STICKER_ANNOTATION', parent: msg.key } });
    else await sock.sendMessage(jid, { sticker }, { quoted: msg });
  }
  catch (err) { console.error('Command sticker send error:', err?.message || err); if (mode === 'sticker') react(sock, jid, msg.key, emoji); }
}
