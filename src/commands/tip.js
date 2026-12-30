const { SlashCommandBuilder } = require('discord.js');
const { ensureUser, applyTransfer } = require('../services/wallet');
const { truncateText, formatSats } = require('../utils/format');
const { invalidAmountMessage, parseAmount } = require('../utils/amount');
const { buildEmbed, safeDeferReply, safeEditReply, sendDm } = require('../utils/interactions');
const { EMOJI } = require('../emoji');

const MIN_TIP_AMOUNT = 1;
const MAX_RECIPIENTS = 7;
const DM_BATCH_SIZE = 5;

const data = new SlashCommandBuilder()
  .setName('tip')
  .setDescription('Send sats to one or more users from your balance')
  .setDMPermission(true)
  .addNumberOption((option) =>
    option
      .setName('amount')
      .setDescription('Amount per user in satoshis (up to 2 decimals)')
      .setRequired(true)
      .setMinValue(MIN_TIP_AMOUNT)
  )
  .addUserOption((option) =>
    option
      .setName('user1')
      .setDescription('User to tip')
      .setRequired(true)
  );

for (let i = 2; i <= MAX_RECIPIENTS; i += 1) {
  data.addUserOption((option) =>
    option
      .setName(`user${i}`)
      .setDescription(`Additional user to tip (${i})`)
      .setRequired(false)
  );
}

function formatTipMessage({ sender, recipients, amount, total }) {
  if (recipients.length === 1) {
    return `${EMOJI.djAdi} ${sender.toString()} tipped ${recipients[0].toString()} ${formatSats(amount)}`;
  }

  return [
    `${EMOJI.djAdi} ${sender.toString()} tipped ${recipients.length} users (${formatSats(total)} total)`,
    ...recipients.map((user) => `${EMOJI.slice} ${user.toString()} +${formatSats(amount)}`),
  ].join('\n');
}

async function execute(interaction) {
  const amount = parseAmount(interaction.options.getNumber('amount', true), MIN_TIP_AMOUNT);
  const rawUsers = [interaction.options.getUser('user1', true)];
  for (let i = 2; i <= MAX_RECIPIENTS; i += 1) {
    const extraUser = interaction.options.getUser(`user${i}`);
    if (extraUser) rawUsers.push(extraUser);
  }

  if (!(await safeDeferReply(interaction, { ephemeral: false }))) return;

  if (amount === null) {
    const embed = buildEmbed({
      title: 'Tip Failed ⚠️',
      description: invalidAmountMessage(MIN_TIP_AMOUNT),
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
    return;
  }

  const seen = new Set();
  const recipients = [];
  for (const user of rawUsers) {
    if (user.bot || user.id === interaction.user.id || seen.has(user.id)) continue;
    seen.add(user.id);
    recipients.push(user);
  }

  if (recipients.length === 0) {
    let description = 'No valid recipients to tip (cannot tip bots or yourself).';
    if (rawUsers.every((user) => user.bot)) {
      description = 'You cannot tip bots.';
    } else if (rawUsers.every((user) => user.id === interaction.user.id)) {
      description = 'You cannot tip yourself.';
    }

    const embed = buildEmbed({
      title: 'Tip Failed ⚠️',
      description,
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
    return;
  }

  try {
    await ensureUser(interaction.user.id, interaction.user.username);

    const total = await applyTransfer({
      sender: { id: interaction.user.id, username: interaction.user.username },
      recipients: recipients.map((user) => ({ id: user.id, username: user.username })),
      amountPer: amount,
      reason: 'tip',
    });

    console.log('Tip transfer total:', total);

    await safeEditReply(
      interaction,
      formatTipMessage({
        sender: interaction.user,
        recipients,
        amount,
        total,
      })
    );

    for (let i = 0; i < recipients.length; i += DM_BATCH_SIZE) {
      const batch = recipients.slice(i, i + DM_BATCH_SIZE);
      await Promise.allSettled(
        batch.map((recipientUser) =>
          sendDm(
            recipientUser,
            `${EMOJI.djAdi} ${interaction.user.toString()} tipped you ${formatSats(amount)}`
          )
        )
      );
    }
  } catch (error) {
    const embed = buildEmbed({
      title: 'Tip Failed ⚠️',
      description: truncateText(error.message, 200),
      color: 0xe74c3c,
    });
    await safeEditReply(interaction, { embeds: [embed] });
  }
}

module.exports = { data, execute, formatTipMessage };
