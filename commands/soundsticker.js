// .soundsticker  video (with sound) -> sound sticker: an animated sticker that plays its audio when tapped.
// Use it by replying to a video, or send the video with the command as its caption.
//   .soundsticker        uses the first MAX_SOUND_SECONDS seconds (default 8, env SOUND_STICKER_MAX_SECONDS, max 20)
//   .soundsticker 5      uses the first 5 seconds
// The sound only plays on phones that already have WhatsApp's sound-sticker update; older versions show a plain animated sticker.
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { BOT_NAME, PREFIX, logger } from '../lib/config.js';
import { DEFAULT_FOOTER, applyBrand } from '../lib/brand.js';
import { unwrapMessage } from '../lib/text.js';
import { MAX_INPUT_BYTES } from '../lib/stickers.js';
import { MAX_SOUND_SECONDS, makeSoundSticker, sendSoundSticker } from '../lib/soundsticker.js';

// The video this command works on: the message itself (video + caption) or the message that was replied to.
function findVideo(msg, jid) {
  const own = unwrapMessage(msg.message);
  if (own.videoMessage) return { kind: 'video', part: own.videoMessage, target: msg };
  if (own.imageMessage || own.stickerMessage) return { kind: own.imageMessage ? 'image' : 'sticker' };
  const ctx = own.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
  if (!quoted) return null;
  if (quoted.videoMessage) {
    return { kind: 'video', part: quoted.videoMessage, target: { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: quoted } };
  }
  if (quoted.imageMessage || quoted.stickerMessage) return { kind: quoted.imageMessage ? 'image' : 'sticker' };
  return null;
}

const usage = (p) => `🔊 *Video → Sound sticker*\nReply to a video (with sound) with ${p}soundsticker, or send the video with ${p}soundsticker as the caption.\nThe sticker plays the video's sound when someone taps it.\nOptional: ${p}soundsticker 5 (use only the first 5 seconds, up to ${MAX_SOUND_SECONDS}).\n\n_Needs the newest WhatsApp. Older versions show a normal animated sticker without sound._`;

function failText(err) {
  const m = String(err?.message || err);
  if (err?.missing === 'ffmpeg' || /ffmpeg is not installed/.test(m)) return '❌ ffmpeg is not installed on the server, so this command cannot work.';
  if (err?.noAudio) return '🔇 That video has no sound. Use another video, or *.toasticker* for a silent animated sticker.';
  if (err?.tooBig) return '❌ The sticker came out bigger than WhatsApp allows. Try a shorter or simpler video.';
  if (err?.noProto) return '❌ This Baileys version cannot build sound stickers.';
  if (/libopus|Unknown encoder|Encoder .* not found/i.test(m)) return '❌ This ffmpeg has no Opus / WebP encoder (libopus, libwebp). Install a full ffmpeg build.';
  return '❌ Could not make the sound sticker. Try another video.';
}

export default [
  {
    name: 'soundsticker', aliases: ['ssticker', 'sstk', 'tosoundsticker'], react: '🔊',
    async run({ sock, msg, jid, args, reply }) {
      const media = findVideo(msg, jid);
      if (!media) return reply(usage(PREFIX));
      if (media.kind === 'image') return reply(`🖼️ That is a photo. A sound sticker needs a video with sound.\nFor a normal sticker use ${PREFIX}tosticker.`);
      if (media.kind === 'sticker') return reply(`That is already a sticker. Reply to a *video* with ${PREFIX}soundsticker.`);
      if (Number(media.part.fileLength || 0) > MAX_INPUT_BYTES) return reply(`❌ That video is bigger than ${Math.round(MAX_INPUT_BYTES / 1048576)} MB.`);
      const wanted = Number.parseFloat(String(args?.[0] || ''));
      const seconds = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.ceil(wanted), MAX_SOUND_SECONDS) : MAX_SOUND_SECONDS;
      let input;
      try {
        input = await downloadMediaMessage(media.target, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      } catch (err) { console.error('soundsticker download error:', err?.message || err); return reply('❌ Could not download that video. Forward it again and reply to the new one.'); }
      if (!input?.length || input.length > MAX_INPUT_BYTES) return reply(`❌ That video is bigger than ${Math.round(MAX_INPUT_BYTES / 1048576)} MB.`);
      reply('⏳ Making your sound sticker…').catch(() => {});
      try {
        const meta = { name: applyBrand(sock, BOT_NAME), author: applyBrand(sock, DEFAULT_FOOTER) };
        const { webp, ogg, seconds: secs } = await makeSoundSticker(input, meta, { seconds });
        return await sendSoundSticker(sock, jid, webp, ogg, { quoted: msg, seconds: secs });
      } catch (err) {
        console.error('soundsticker error:', err?.message || err);
        return reply(failText(err));
      }
    },
  },
];
