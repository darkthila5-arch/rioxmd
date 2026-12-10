// Custom sticker pack for the "sticker" command reaction.
// Sources: reactpack/*.webp (shipped with the project) and SESSION_DIR/_reactpack/*.webp (added with .addreact, survives
// redeploys when SESSION_DIR is on the persistent disk). A random one is used for every command.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT_DIR, SESSION_ROOT } from './config.js';

export const BUNDLED_DIR = path.join(ROOT_DIR, 'reactpack');
export const USER_DIR = path.join(SESSION_ROOT, '_reactpack');
export const MAX_PACK_BYTES = 1024 * 1024; // WhatsApp's limit for an animated sticker
const MAX_USER_STICKERS = 100;

const files = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.webp')).map((f) => path.join(dir, f)); } catch { return []; } };
const allFiles = () => [...files(BUNDLED_DIR), ...files(USER_DIR)];

const cache = new Map(); // file -> Buffer
export function packSize() { return allFiles().length; }

export function randomPackSticker() {
  const list = allFiles();
  if (!list.length) return null;
  const file = list[crypto.randomInt(list.length)];
  try {
    if (!cache.has(file)) {
      const buf = fs.readFileSync(file);
      if (!buf.length || buf.length > MAX_PACK_BYTES) return null;
      cache.set(file, buf);
    }
    return cache.get(file);
  } catch { return null; }
}

// Saves a WebP sticker; the same sticker twice is stored once. Returns 'added' | 'duplicate' | 'full'.
export function addPackSticker(webp) {
  if (!Buffer.isBuffer(webp) || webp.length < 20 || webp.toString('latin1', 0, 4) !== 'RIFF' || webp.toString('latin1', 8, 12) !== 'WEBP') throw new Error('not a WebP sticker');
  if (webp.length > MAX_PACK_BYTES) throw new Error('sticker too big');
  fs.mkdirSync(USER_DIR, { recursive: true });
  if (files(USER_DIR).length >= MAX_USER_STICKERS) return 'full';
  const file = path.join(USER_DIR, `${crypto.createHash('sha1').update(webp).digest('hex').slice(0, 16)}.webp`);
  if (fs.existsSync(file)) return 'duplicate';
  fs.writeFileSync(file, webp);
  return 'added';
}

export function clearUserPack() {
  const list = files(USER_DIR);
  for (const f of list) { try { fs.unlinkSync(f); } catch { /* ignore */ } cache.delete(f); }
  return list.length;
}
