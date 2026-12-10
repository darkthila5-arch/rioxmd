// Owner tools for the custom command-reaction sticker pack (see lib/reactpack.js).
//   .addreact     reply to a sticker (or send a sticker with this caption) -> it is used for command reactions
//   .reactpack    how many stickers are in the pack;  .reactpack clear  removes the ones added with .addreact
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { logger } from '../lib/config.js';
import { unwrapMessage } from '../lib/text.js';
import { addPackSticker, clearUserPack, packSize } from '../lib/reactpack.js';

function findSticker(msg, jid) {
  const own = unwrapMessage(msg.message);
  if (own.stickerMessage) return msg;
  const ctx = own.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
  if (!quoted?.stickerMessage) return null;
  return { key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: quoted };
}

export default [
  {
    name: 'addreact', aliases: ['addreactsticker'], owner: true, react: '➕',
    async run({ sock, msg, jid, reply }) {
      const target = findSticker(msg, jid);
      if (!target) return reply('Reply to a sticker with *.addreact* and it will be used as a command reaction sticker.');
      try {
        const buf = await downloadMediaMessage(target, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const res = addPackSticker(buf);
        if (res === 'full') return reply('❌ The pack is full (100 stickers). Use *.reactpack clear* first.');
        if (res === 'duplicate') return reply(`ℹ️ That sticker is already in the pack. (${packSize()} total)`);
        return reply(`✅ Added. The pack has ${packSize()} sticker(s). Set *Command reaction* to *sticker* in /settings to use them.`);
      } catch (err) {
        return reply(`❌ Could not add it: ${/too big/.test(String(err?.message)) ? 'sticker is bigger than 1 MB' : 'send a normal WebP sticker'}.`);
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
