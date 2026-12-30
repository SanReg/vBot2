const { SlashCommandBuilder } = require('discord.js');
const { buildEmbed, safeDeferReply, safeEditReply } = require('../utils/interactions');

const data = new SlashCommandBuilder()
  .setName('help')
  .setDescription('Show available commands')
  .setDMPermission(true);

async function execute(interaction) {
  if (!(await safeDeferReply(interaction, { ephemeral: true }))) return;

  const embed = buildEmbed({
    title: 'Help 📖',
    description: [
      '**/deposit amount** — Create a Lightning invoice + QR to add balance',
      '**/balance** — Show wallet balance and linked address',
      '**/history** — Show last 10 balance entries',
      '**/link address** — Link a Lightning address (name@domain)',
      '**/withdraw amount** — Withdraw to your linked Lightning address',
      '**/pay payreq** — Pay a Lightning invoice from your balance',
      '**$tip <@user> [<@user>...] <amount>** — Tip multiple users from your balance (public)',
      '**/tip amount user1 [user2..user7]** — Tip up to 7 users from your balance (public). Tips, rain and minedrops accept up to 2 decimals, e.g. 1.25',
      '**/rain amount maxcount [role]** — Rain sats on recent users in a channel (optionally filtered by role)',
      '**/drop amount messageid reaction** — Send sats to everyone who reacted to a message',
      '**/slice amount slices type [duration] [note]** — Drop a pot of sats for players to claim random or even slices',
      '**/leaderboard type** — Top makers or catchers',
      '**/block add|remove|list** — Exclude users from your rains, drops, slices and minedrops',
    ].join('\n'),
    color: 0x9b59b6,
  });

  await safeEditReply(interaction, { embeds: [embed] });
}

module.exports = { data, execute };
