// Sound stickers: an animated sticker that plays its own audio when tapped (WhatsApp, Nov 2026).
//   makeSoundSticker(videoBuffer, meta)  video -> { webp, ogg, seconds }   (needs ffmpeg with libwebp + libopus)
//   sendSoundSticker(sock, jid, webp, ogg, { quoted, seconds })            sends ONE native sound sticker message
//
// The wire format is reverse engineered (WhatsApp has no public docs for it), taken from Baileys issue #2932 and the
// open-source bots that already send it:
//   Message.134 (audioStickerMessage, a FutureProofMessage)
//     .1  Message
//       .26 StickerMessage  { ...the normal sticker fields..., 24 = 0, 26 = AudioMessage }
// Baileys 6.7.x does not know field 134 or StickerMessage.26, so a message only ever goes out as a plain sticker.
// We fix that with ONE small patch on proto.Message.encode that only touches stickers we registered (by their file hash);
// every other message is encoded exactly like before.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { proto, generateWAMessageFromContent, prepareWAMessageMedia } from '@whiskeysockets/baileys';
import { addStickerMeta, STICKER_SIZE } from './stickers.js';
import { remember } from './msgstore.js';

export const MAX_SOUND_SECONDS = Math.min(20, Math.max(1, Number(process.env.SOUND_STICKER_MAX_SECONDS || 8)));
const MAX_STICKER_BYTES = 500 * 1024; // the size WhatsApp's own sound stickers stay under

/* ---------- tiny protobuf writer (only what we need) ---------- */
const varint = (n) => {
  const out = [];
  let v = Number(n);
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return Buffer.from(out);
};
export const lenField = (field, bytes) => Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes]); // wire type 2
export const intField = (field, n) => Buffer.concat([varint(field << 3), varint(n)]);                              // wire type 0

// Bytes of the FutureProofMessage that goes into Message.134, given the already encoded StickerMessage and AudioMessage.
export function futureProofBytes(stickerBytes, audioBytes) {
  const stickerWithAudio = Buffer.concat([stickerBytes, intField(24, 0), lenField(26, audioBytes)]);
  const innerMessage = lenField(26, stickerWithAudio); // Message { stickerMessage }
  return lenField(1, innerMessage);                    // FutureProofMessage { message }
}
// The same, complete with the Message.134 tag + length (what ends up on the wire).
export const soundStickerField = (stickerBytes, audioBytes) => lenField(134, futureProofBytes(stickerBytes, audioBytes));

/* ---------- the encode patch ---------- */
const registry = new Map(); // sticker file hash (hex) -> { audio: Buffer (encoded AudioMessage), at }
const TTL_MS = 2 * 60 * 60 * 1000; // as long as msgstore keeps sent messages, so "retry" requests still carry the sound
const hashOf = (m) => (m?.fileSha256 ? Buffer.from(m.fileSha256).toString('hex') : null);

function register(hash, audioBytes) {
  registry.set(hash, { audio: audioBytes, at: Date.now() });
  if (registry.size > 500) for (const k of [...registry.keys()].slice(0, 100)) registry.delete(k);
}
setInterval(() => { const cut = Date.now() - TTL_MS; for (const [k, v] of registry) if (v.at < cut) registry.delete(k); }, 10 * 60 * 1000).unref();

let patched = false;
export function installPatch() {
  if (patched) return true;
  const M = proto?.Message;
  if (!M || typeof M.encode !== 'function' || !M.StickerMessage) return false;
  const original = M.encode;
  M.encode = function patchedEncode(message, writer) {
    const hash = message?.stickerMessage ? hashOf(message.stickerMessage) : null;
    const entry = hash ? registry.get(hash) : null;
    if (!entry) return original.call(this, message, writer);
    // Everything except the sticker (messageContextInfo for example) goes through the normal encoder ...
    const { stickerMessage, ...rest } = message;
    const w = original.call(this, rest, writer);
    // ... and the sticker is written as Message.134, together with its audio. (Works for a nested message too,
    // because the writer the caller passed in is the one we keep writing to.)
    const stickerBytes = Buffer.from(M.StickerMessage.encode(stickerMessage).finish());
    w.uint32((134 << 3) | 2).bytes(futureProofBytes(stickerBytes, entry.audio));
    return w;
  };
  M.encode.__soundSticker = true;
  patched = true;
  return true;
}

/* ---------- ffmpeg ---------- */
function run(cmd, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      if (err.code === 'ENOENT') return reject(Object.assign(new Error(`${cmd} is not installed`), { missing: cmd }));
      reject(new Error(`${cmd} failed: ${String(stderr || err.message).slice(-300)}`));
    });
  });
}

const MAX_JOBS = Math.max(1, Number(process.env.MAX_STICKER_JOBS || 2));
let running = 0;
const waiting = [];
async function limited(fn) {
  if (running >= MAX_JOBS) await new Promise((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; waiting.shift()?.(); }
}

const FIT = `format=rgba,scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1`;

async function hasAudio(file) {
  try {
    const out = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], 30000);
    return /audio/.test(out);
  } catch (err) {
    if (err.missing) { // no ffprobe: ask ffmpeg itself
      try { await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-t', '0.1', '-f', 'null', '-'], 30000); return true; } catch { return false; }
    }
    return false;
  }
}

// video (with sound) -> animated 512x512 WebP + Ogg/Opus audio of the same length
export function makeSoundSticker(input, meta, { seconds = MAX_SOUND_SECONDS } = {}) {
  return limited(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rio-sound-'));
    try {
      const src = path.join(dir, 'in'), webpOut = path.join(dir, 'out.webp'), oggOut = path.join(dir, 'out.ogg');
      await fs.writeFile(src, input);
      if (!(await hasAudio(src))) throw Object.assign(new Error('no audio'), { noAudio: true });
      const len = String(Math.min(seconds, MAX_SOUND_SECONDS));
      let best = null;
      for (const [fps, q] of [[15, 45], [12, 35], [10, 26], [8, 18]]) { // smaller and smaller until it fits
        await run('ffmpeg', ['-y', '-v', 'error', '-t', len, '-i', src, '-an', '-vf', `fps=${fps},${FIT}`, '-c:v', 'libwebp', '-lossless', '0', '-quality', String(q), '-compression_level', '6', '-preset', 'default', '-loop', '0', '-f', 'webp', webpOut]);
        const buf = await fs.readFile(webpOut);
        if (!best || buf.length < best.length) best = buf;
        if (buf.length <= MAX_STICKER_BYTES) break;
      }
      if (best.length > 1024 * 1024) throw Object.assign(new Error('sticker too big'), { tooBig: true });
      // The tapped sound: Ogg / Opus, mono, same length as the picture.
      await run('ffmpeg', ['-y', '-v', 'error', '-t', len, '-i', src, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', oggOut]);
      const ogg = await fs.readFile(oggOut);
      let secs = Number(len);
      try { // real length of the audio (can be shorter than the cut when the video is short)
        const d = parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', oggOut], 30000));
        if (d > 0) secs = d;
      } catch { /* keep the cut length */ }
      return { webp: addStickerMeta(best, meta), ogg, seconds: Math.max(1, Math.round(secs)) };
    } finally { fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  });
}

/* ---------- send ---------- */
export async function sendSoundSticker(sock, jid, webp, ogg, { quoted, seconds = 5 } = {}) {
  if (!installPatch()) throw Object.assign(new Error('Baileys proto not available'), { noProto: true });
  // Upload the sticker and the audio as two normal media files, so both get real WhatsApp urls / keys.
  const stickerMedia = await prepareWAMessageMedia({ sticker: webp }, { upload: sock.waUploadToServer });
  const audioMedia = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: false, seconds },
    { upload: sock.waUploadToServer },
  );
  const sticker = stickerMedia.stickerMessage;
  const audio = audioMedia.audioMessage;
  if (!sticker?.fileSha256 || !audio) throw new Error('upload failed');
  sticker.isAnimated = true;
  audio.ptt = false;
  audio.seconds = audio.seconds || seconds;
  audio.mimetype = 'audio/ogg; codecs=opus'; // with plain "audio/ogg" the sticker shows but stays silent
  register(hashOf(sticker), Buffer.from(proto.Message.AudioMessage.encode(audio).finish()));
  const waMsg = generateWAMessageFromContent(jid, { stickerMessage: sticker }, { userJid: sock.user?.id, quoted });
  remember(waMsg.key.id, waMsg.message); // keep it for retry requests (the hash stays registered as long as it is kept)
  await sock.relayMessage(jid, waMsg.message, { messageId: waMsg.key.id });
  return waMsg;
}
