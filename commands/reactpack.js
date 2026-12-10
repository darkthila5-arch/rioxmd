// Owner tools for the custom command-reaction sticker pack (see lib/reactpack.js).
//   .addreact     reply to a sticker (or send a sticker with this caption) -> it is used for command reactions
//   .reactpack    how many stickers are in the pack;  .reactpack clear  removes the ones added with .addreact
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { logger } from '../lib/config.js';
import { unwrapMessage } from '../lib/text.js';
import { addPackSticker, clearUserPack, packSize } from '../lib/reactpack.js';

// WhatsApp's own animated stickers arrive wrapped in lottieStickerMessage; unwrap them so they are at least recognised.
function stickerOf(m) { return m.stickerMessage || m.lottieStickerMessage?.message?.stickerMessage || null; }

function findSticker(msg, jid) {
  const own = unwrapMessage(msg.message);
  if (stickerOf(own)) return { target: msg, part: stickerOf(own) };
  const ctx = own.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
  const part = quoted && stickerOf(quoted);
  if (!part) return null;
  const message = quoted.stickerMessage ? quoted : { stickerMessage: part };
  return { part, target: { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message } };
}

export default [
  {
    name: 'addreact', aliases: ['addreactsticker'], owner: true, react: '➕',
    async run({ sock, msg, jid, reply }) {
      const found = findSticker(msg, jid);
      if (!found) return reply('Reply to a sticker with *.addreact* and it will be used as a command reaction sticker.');
      const { target, part } = found;
      if (/was|lottie/i.test(part.mimetype || '') || part.isLottie) return reply('❌ That is a WhatsApp Lottie sticker (.was format). It cannot be sent as a reaction sticker. Use a normal animated WebP sticker.');
      try {
        const buf = await downloadMediaMessage(target, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const res = addPackSticker(buf);
        if (res === 'full') return reply('❌ The pack is full (100 stickers). Use *.reactpack clear* first.');
        if (res === 'duplicate') return reply(`ℹ️ That sticker is already in the pack. (${packSize()} total)`);
        return reply(`✅ Added. The pack has ${packSize()} sticker(s). Set *Command reaction* to *sticker* in /settings to use them.`);
      } catch (err) {
        const m = String(err?.message || err);
        console.error('addreact error:', m);
        return reply(`❌ Could not add it: ${/too big/.test(m) ? `sticker is bigger than 1 MB (${Math.round(Number(part.fileLength || 0) / 1024)} KB)` : /not a WebP/.test(m) ? `not a WebP file (${part.mimetype || 'unknown type'})` : m.slice(0, 120)}`);
      }
    },
  },
  {
    name: 'reactpack', owner: true, react: '🎭',
    async run({ args, reply }) {
      if ((args[0] || '').toLowerCase() === 'clear') return reply(`🗑️ Removed ${clearUserPack()} added sticker(s). ${packSize()} left (those in the reactpack/ folder).`);
      return reply(`🎭 Reaction sticker pack: ${packSize()} sticker(s).\n• *.addreact* (reply to a sticker) adds one\n• *.reactpack clear* removes the added ones`);
    },
  },
];
