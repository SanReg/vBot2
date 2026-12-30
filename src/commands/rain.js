const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { getBlockedIds } = require('../services/blocks');
const { ensureUser, getBalance, applyTransfer } = require('../services/wallet');
const { truncateText, formatSats } = require('../utils/format');
const { invalidAmountMessage, parseAmount, multiplyAmount } = require('../utils/amount');
const { buildEmbed, safeDeferReply, safeEditReply, sendDm } = require('../utils/interactions');
const { EMOJI } = require('../emoji');

const MIN_RAIN_AMOUNT = 1;
const MAX_MESSAGES_TO_SCAN = 1000;
const MEMBER_FETCH_BATCH_SIZE = 100;
const MEMBER_FETCH_TIMEOUT_MS = 15_000;

const data = new SlashCommandBuilder()
  .setName('rain')
  .setDescription('Send sats to recent users in this channel')
  .setDMPermission(false)
  .addNumberOption((option) =>
    option
      .setName('amount')
      .setDescription('Amount per user in satoshis (up to 2 decimals)')
      .setRequired(true)
      .setMinValue(MIN_RAIN_AMOUNT)
  )
  .addIntegerOption((option) =>
    option
      .setName('maxcount')
      .setDescription('Maximum number of recipients')
      .setRequired(true)
      .setMinValue(1)
      .setMaxValue(50)
  )
  .addRoleOption((option) =>
    option
      .setName('role')
      .setDescription('Only rain users who have this role')
      .setRequired(false)
  );

async function fetchMembersByIds(guild, userIds) {
  const members = new Map();

  for (let i = 0; i < userIds.length; i += MEMBER_FETCH_BATCH_SIZE) {
    const chunk = userIds.slice(i, i + MEMBER_FETCH_BATCH_SIZE);
    const fetched = await guild.members.fetch({
      user: chunk,
      time: MEMBER_FETCH_TIMEOUT_MS,
    });
    for (const [id, member] of fetched) {
      members.set(id, member);
    }
  }

  return members;
}

async function getRecentRecipients(channel, excludeId, count, blockedIds, roleId = null) {
  const recipients = [];
  const seen = new Set();
  let lastId;
  let fetched = 0;

  while (fetched < MAX_MESSAGES_TO_SCAN && recipients.length < count) {
    const batch = await channel.messages.fetch({ limit: 100, before: lastId });
    if (batch.size === 0) break;
    fetched += batch.size;
    lastId = batch.last().id;

    const batchCandidates = [];
    for (const message of batch.values()) {
      if (!message.author || message.author.bot) continue;
      if (message.author.id === excludeId) continue;
      if (blockedIds.has(message.author.id)) continue;
      if (seen.has(message.author.id)) continue;

      seen.add(message.author.id);
      batchCandidates.push({ id: message.author.id, username: message.author.username });

      if (!roleId && recipients.length + batchCandidates.length >= count) break;
    }

    if (!roleId) {
      recipients.push(...batchCandidates);
    } else if (batchCandidates.length > 0) {
      const members = await fetchMembersByIds(
        channel.guild,
        batchCandidates.map((candidate) => candidate.id)
      );

      for (const candidate of batchCandidates) {
        const member = members.get(candidate.id);
        if (!member || !member.roles.cache.has(roleId)) continue;

        recipients.push(candidate);
        if (recipients.length >= count) break;
      }
    }

    if (batch.size < 100) break;
  }

  return recipients;
}

async function execute(interaction) {
  const amount = parseAmount(interaction.options.getNumber('amount', true), MIN_RAIN_AMOUNT);
  const maxcount = interaction.options.getInteger('maxcount', true);
  const role = interaction.options.getRole('role');

  if (!(await safeDeferReply(interaction, { ephemeral: false }))) return;

  if (amount === null) {
    const embed = buildEmbed({
      title: 'Rain Failed ⚠️',
      description: invalidAmountMessage(MIN_RAIN_AMOUNT),
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
    return;
  }

  if (!interaction.inGuild() || !interaction.guild || !interaction.channel || !interaction.channel.isTextBased()) {
    const embed = buildEmbed({
      title: 'Rain Failed ⚠️',
      description: 'Rain can only be used in a server text channel.',
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
    return;
  }

  try {
    const maxTotal = multiplyAmount(amount, maxcount);
    const balance = await getBalance(interaction.user.id);
    if (balance < maxTotal) {
      const embed = buildEmbed({
        title: 'Rain Failed ⚠️',
        description: `Insufficient balance. Needed ${formatSats(maxTotal)} for up to ${maxcount} ${maxcount === 1 ? 'user' : 'users'}.`,
        color: 0xe74c3c,
      });
      await safeEditReply(interaction, { embeds: [embed] });
      return;
    }

    const preparingEmbed = buildEmbed({
      title: `${EMOJI.rain} Preparing Rain`,
      description: role
        ? `${EMOJI.peperain} Scanning channel for active users with <@&${role.id}>...`
        : `${EMOJI.peperain} Scanning channel for active users...`,
      color: 0x8e44ad,
    });
    await safeEditReply(interaction, { embeds: [preparingEmbed] });

    const blockedIds = await getBlockedIds(interaction.user.id);
    const recipients = await getRecentRecipients(
      interaction.channel,
      interaction.user.id,
      maxcount,
      blockedIds,
      role ? role.id : null
    );

    console.log('Rain recipients:', recipients);

    if (recipients.length === 0) {
      const embed = buildEmbed({
        title: 'Rain Failed ⚠️',
        description: role
          ? `No recent users with <@&${role.id}> found in this channel.`
          : 'No recent users found in this channel.',
        color: 0xe74c3c,
      });
      await safeEditReply(interaction, { embeds: [embed] });
      return;
    }

    await ensureUser(interaction.user.id, interaction.user.username);

    const total = await applyTransfer({
      sender: { id: interaction.user.id, username: interaction.user.username },
      recipients,
      amountPer: amount,
      reason: 'rain',
    });

    console.log('Rain transfer total:', total);

    const recipientMentions = recipients.map((recipient) => `<@${recipient.id}>`);
    const listed = recipientMentions.slice(0, 10);
    const remaining = recipientMentions.length - listed.length;
    const listLines = listed.map(
      (mention) => `${EMOJI.slice} ${mention} +${amount} ${EMOJI.sats}`
    );
    if (remaining > 0) {
      listLines.push(`${EMOJI.slice} ... and ${remaining} more users`);
    }

    const otherRecipientNames = recipients.slice(10).map((recipient) => recipient.username);
    const footerText = otherRecipientNames.length
      ? truncateText(`Other users rained are: ${otherRecipientNames.join(', ')}`, 200)
      : null;

    const summaryLines = [
      `${EMOJI.purpleflame} Total Amount: ${formatSats(total)}`,
      `${EMOJI.purpleflame} Per User: ${formatSats(amount)}`,
      `${EMOJI.purpleflame} Recipients: ${recipients.length} users`,
    ];
    if (role) {
      summaryLines.push(`${EMOJI.purpleflame} Role: <@&${role.id}>`);
    }

    const embed = new EmbedBuilder()
      .setColor(0x8e44ad)
      .setDescription(
        [
          `${EMOJI.rain} **Rain**`,
          `${interaction.user.toString()} is making it rain!`,
          '',
          `${EMOJI.peperain} **Rain Summary**`,
          ...summaryLines,
          '',
          `${EMOJI.bump} **Lucky Recipients**`,
          listLines.join('\n'),
        ].join('\n')
      );

    if (footerText) {
      embed.setFooter({ text: footerText });
    }

    await safeEditReply(interaction, { embeds: [embed] });

    // Send DMs in parallel batches of 5 to respect Discord rate limits
    const DM_BATCH_SIZE = 5;
    for (let i = 0; i < recipients.length; i += DM_BATCH_SIZE) {
      const batch = recipients.slice(i, i + DM_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async (recipient) => {
          const user = await interaction.client.users.fetch(recipient.id);
          await sendDm(
            user,
            `${EMOJI.rain} ${interaction.user.toString()} rained you ${formatSats(amount)}`
          );
        })
      );
    }
  } catch (error) {
    const embed = buildEmbed({
      title: 'Rain Failed ⚠️',
      description: truncateText(error.message, 200),
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
  }
}

module.exports = { data, execute, getRecentRecipients };
