const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const crypto = require('crypto');
const {
  generateSliceAmounts,
  ensureSliceDropsTable,
  createSliceDrop,
  setSliceDropMessage,
  getSliceDrop,
  listSliceDrops,
  claimSlice,
  refundSliceDrop,
} = require('../services/slices');
const { isBlocked } = require('../services/blocks');
const { formatSats, truncateText } = require('../utils/format');
const { invalidAmountMessage, parseAmount } = require('../utils/amount');
const { buildEmbed, safeDeferReply, safeEditReply, sendDm } = require('../utils/interactions');
const { EMOJI, EMOJI_ID } = require('../emoji');

const SLICE_BUTTON_PREFIX = 'slice:claim:';
const MIN_SLICE_AMOUNT = 50;
const MIN_SLICES = 2;
const MAX_SLICES = 50;
const DEFAULT_DURATION_MS = 5 * 60 * 1000;
const MIN_DURATION_MS = 60 * 1000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const EXPIRY_RETRY_MS = 30 * 1000;
const BOARD_EDIT_THROTTLE_MS = 800;

const DISTRIBUTION_CHOICES = [
  { name: 'Random (Lucky Slices)', value: 'random' },
  { name: 'Even (Equal Split)', value: 'even' },
];

const data = new SlashCommandBuilder()
  .setName('slice')
  .setDescription('Drop a pot of sats for players to claim slices')
  .setDMPermission(false)
  .addNumberOption((option) =>
    option
      .setName('amount')
      .setDescription('Total pot in satoshis (up to 2 decimals)')
      .setRequired(true)
      .setMinValue(MIN_SLICE_AMOUNT)
  )
  .addIntegerOption((option) =>
    option
      .setName('slices')
      .setDescription('Number of slices players can claim (2-50)')
      .setRequired(true)
      .setMinValue(MIN_SLICES)
      .setMaxValue(MAX_SLICES)
  )
  .addStringOption((option) =>
    option
      .setName('type')
      .setDescription('How the pot is split across slices')
      .setRequired(true)
      .addChoices(...DISTRIBUTION_CHOICES)
  )
  .addStringOption((option) =>
    option
      .setName('duration')
      .setDescription('How long the drop stays open, e.g. 5m, 2h, 24h (default 5m, max 24h)')
  )
  .addStringOption((option) =>
    option
      .setName('note')
      .setDescription('Optional message to display on the drop')
      .setMaxLength(100)
  );

// Open drops live in slice_drops; these maps only hold local expiry timers and edit throttles.
const expiryTimers = new Map();
const boardEditState = new Map();

function parseDuration(input) {
  if (!input) return DEFAULT_DURATION_MS;

  const match = /^(\d+)\s*(m|h)$/i.exec(input.trim());
  if (!match) return null;

  const unitMs = match[2].toLowerCase() === 'h' ? 60 * 60 * 1000 : 60 * 1000;
  const durationMs = Number(match[1]) * unitMs;
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) return null;
  return durationMs;
}

function buildProgressBar(claimed, total, width = 10) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, claimed / total)) : 0;
  const filled = Math.round(ratio * width);
  return `${'▰'.repeat(filled)}${'▱'.repeat(width - filled)}`;
}

function findTopClaim(claims) {
  if (!claims || claims.length === 0) return null;
  return claims.reduce((best, current) => (current.amount > best.amount ? current : best), claims[0]);
}

function buildSliceRow(drop, status) {
  const claimedCount = drop.claims.length;
  const remainingSlices = Math.max(0, drop.totalSlices - claimedCount);
  const button = new ButtonBuilder()
    .setCustomId(`${SLICE_BUTTON_PREFIX}${drop.id}`)
    .setEmoji(EMOJI_ID.slice);

  if (status === 'active') {
    button
      .setStyle(ButtonStyle.Primary)
      .setLabel(`Grab a Slice (${remainingSlices} left)`);
  } else if (status === 'completed') {
    button
      .setStyle(ButtonStyle.Secondary)
      .setLabel(`All ${drop.totalSlices} Slices Claimed`)
      .setDisabled(true);
  } else {
    button
      .setStyle(ButtonStyle.Secondary)
      .setLabel(`Expired (${claimedCount}/${drop.totalSlices} Claimed)`)
      .setDisabled(true);
  }

  return new ActionRowBuilder().addComponents(button);
}

function buildSliceEmbed(drop, status) {
  const isRandom = drop.distributionType === 'random';
  const claimedCount = drop.claims.length;
  const claimedTotal = Math.max(
    0,
    Math.round((drop.totalSats - drop.remainingSats) * 100) / 100
  );
  const topClaim = isRandom ? findTopClaim(drop.claims) : null;
  const progress = buildProgressBar(claimedCount, drop.totalSlices);
  const noteBlock = drop.note ? `> *${drop.note}*\n` : '';

  if (status === 'active') {
    const expiresUnix = Math.floor(drop.expiresAt.getTime() / 1000);
    const evenApprox = Math.round((drop.totalSats / drop.totalSlices) * 100) / 100;

    const lines = [
      `${noteBlock}${EMOJI.bump} <@${drop.hostId}> dropped **${formatSats(drop.totalSats)}** split into **${drop.totalSlices}** slices!`,
      '',
      `${progress}  **${claimedCount} / ${drop.totalSlices}** claimed`,
      '',
      `${EMOJI.purpleflame} **Pot:** ${formatSats(drop.totalSats)} (${formatSats(drop.remainingSats)} left)`,
      `${EMOJI.slice} **Mode:** ${isRandom ? 'Random (Lucky Slices)' : `Even Split (~${formatSats(evenApprox)} each)`}`,
      `⏳ **Expires:** <t:${expiresUnix}:R>`,
    ];

    if (claimedCount > 0) {
      const recent = drop.claims.slice(-8).reverse();
      const claimLines = recent.map((claim) => {
        const icon =
          isRandom && claimedCount >= 2 && topClaim && claim.userId === topClaim.userId
            ? EMOJI.crown
            : EMOJI.slice;
        return `${icon} <@${claim.userId}> **+${formatSats(claim.amount)}**`;
      });
      if (claimedCount > recent.length) {
        claimLines.push(`${EMOJI.slice} *... and ${claimedCount - recent.length} earlier*`);
      }
      lines.push('', `**Recent Slices**`, ...claimLines);
    }

    return new EmbedBuilder()
      .setTitle(`${EMOJI.slice} Slice Drop • ${isRandom ? 'Lucky Random' : 'Even Split'}`)
      .setDescription(lines.join('\n'))
      .setColor(isRandom ? 0x9b59b6 : 0x3498db)
      .setFooter({ text: 'One slice per user • Click below to claim' });
  }

  if (status === 'completed') {
    const ordered = isRandom
      ? [...drop.claims].sort((a, b) => b.amount - a.amount)
      : drop.claims;
    const listed = ordered.slice(0, 10);
    const extra = ordered.slice(10);

    const lines = [
      `${noteBlock}All **${drop.totalSlices}** slices from <@${drop.hostId}>'s **${formatSats(drop.totalSats)}** drop have been claimed!`,
      '',
      `${progress}  **${drop.totalSlices} / ${drop.totalSlices}** claimed`,
    ];

    if (isRandom && topClaim) {
      lines.push(
        '',
        `${EMOJI.crown} **Biggest Slice:** <@${topClaim.userId}> — **${formatSats(topClaim.amount)}**`
      );
    }

    const winnerLines = listed.map((claim, idx) => {
      const icon = isRandom && idx === 0 ? EMOJI.crown : EMOJI.slice;
      return `${icon} <@${claim.userId}> **+${formatSats(claim.amount)}**`;
    });
    if (extra.length > 0) {
      winnerLines.push(`${EMOJI.slice} *... and ${extra.length} more claimers*`);
    }

    lines.push('', `${EMOJI.bump} **Claimers**`, ...winnerLines);

    const embed = new EmbedBuilder()
      .setTitle(`${EMOJI.pepecute} Slice Drop Complete!`)
      .setDescription(lines.join('\n'))
      .setColor(0x2ecc71);

    if (extra.length > 0) {
      embed.setFooter({
        text: truncateText(
          `Also claimed: ${extra.map((c) => c.username).join(', ')}`,
          250
        ),
      });
    } else {
      embed.setFooter({
        text: isRandom ? 'Lucky Random • All slices claimed' : 'Even Split • All slices claimed',
      });
    }

    return embed;
  }

  // Expired
  const summary =
    claimedCount === 0
      ? `Time's up! Nobody claimed a slice. **${formatSats(drop.totalSats)}** was refunded to <@${drop.hostId}>.`
      : `Time's up! **${claimedCount} / ${drop.totalSlices}** slices were claimed (**${formatSats(claimedTotal)}** paid out). The remaining **${formatSats(drop.remainingSats)}** was refunded to <@${drop.hostId}>.`;
  const lines = [
    `${noteBlock}${summary}`,
    '',
    `${progress}  **${claimedCount} / ${drop.totalSlices}** claimed`,
  ];

  const embed = new EmbedBuilder()
    .setTitle(`${EMOJI.mineMiss} Slice Drop Expired`)
    .setColor(0x2f3136);

  if (claimedCount > 0) {
    const ordered = isRandom
      ? [...drop.claims].sort((a, b) => b.amount - a.amount)
      : drop.claims;
    const listed = ordered.slice(0, 10);
    const extra = ordered.slice(10);

    if (isRandom && claimedCount >= 2 && topClaim) {
      lines.push(
        '',
        `${EMOJI.crown} **Biggest Slice:** <@${topClaim.userId}> — **${formatSats(topClaim.amount)}**`
      );
    }

    const winnerLines = listed.map((claim, idx) => {
      const icon = isRandom && claimedCount >= 2 && idx === 0 ? EMOJI.crown : EMOJI.slice;
      return `${icon} <@${claim.userId}> **+${formatSats(claim.amount)}**`;
    });
    if (extra.length > 0) {
      winnerLines.push(`${EMOJI.slice} *... and ${extra.length} more claimers*`);
    }
    lines.push('', `**Claimers**`, ...winnerLines);

    if (extra.length > 0) {
      embed.setFooter({
        text: truncateText(
          `Also claimed: ${extra.map((c) => c.username).join(', ')}`,
          250
        ),
      });
    }
  }

  embed.setDescription(lines.join('\n'));
  return embed;
}

function clearExpiry(dropId) {
  clearTimeout(expiryTimers.get(dropId));
  expiryTimers.delete(dropId);
}

function clearBoardEdit(dropId) {
  const state = boardEditState.get(dropId);
  if (state && state.timer) clearTimeout(state.timer);
  boardEditState.delete(dropId);
}

function scheduleBoardUpdate(message, drop, isFinished) {
  const existing = boardEditState.get(drop.id);

  if (isFinished) {
    clearBoardEdit(drop.id);
    message
      .edit({
        embeds: [buildSliceEmbed(drop, 'completed')],
        components: [buildSliceRow(drop, 'completed')],
      })
      .catch((error) => console.error('Failed to update completed slice drop message:', error.message));
    return;
  }

  const now = Date.now();
  const state = existing || { lastEditAt: 0, timer: null, latestDrop: drop };
  if (drop.claims.length >= state.latestDrop.claims.length) {
    state.latestDrop = drop;
  }
  boardEditState.set(drop.id, state);

  const flush = () => {
    const current = boardEditState.get(drop.id);
    if (!current) return;
    current.timer = null;
    current.lastEditAt = Date.now();
    const snapshot = current.latestDrop;
    message
      .edit({
        embeds: [buildSliceEmbed(snapshot, 'active')],
        components: [buildSliceRow(snapshot, 'active')],
      })
      .catch((error) => console.error('Failed to update active slice drop message:', error.message));
  };

  if (state.timer) return;

  const elapsed = now - state.lastEditAt;
  if (elapsed >= BOARD_EDIT_THROTTLE_MS) {
    flush();
  } else {
    state.timer = setTimeout(flush, BOARD_EDIT_THROTTLE_MS - elapsed);
  }
}

function scheduleExpiry(client, dropId, expiresAt) {
  clearExpiry(dropId);
  const delay = Math.max(0, expiresAt.getTime() - Date.now());
  expiryTimers.set(
    dropId,
    setTimeout(async () => {
      expiryTimers.delete(dropId);
      try {
        await expireSliceDrop(client, dropId);
      } catch (error) {
        console.error('Failed to expire slice drop, will retry:', error.message);
        scheduleExpiry(client, dropId, new Date(Date.now() + EXPIRY_RETRY_MS));
      }
    }, delay)
  );
}

async function expireSliceDrop(client, dropId) {
  clearBoardEdit(dropId);
  const drop = await refundSliceDrop(dropId);
  if (!drop) return;

  if (drop.remainingSats > 0) {
    try {
      const host = await client.users.fetch(drop.hostId);
      const claimedCount = drop.claims.length;
      await sendDm(
        host,
        `${EMOJI.mineMiss} Your slice drop expired (${claimedCount}/${drop.totalSlices} claimed). ${formatSats(drop.remainingSats)} was refunded to your balance.`
      );
    } catch (error) {
      console.error('Slice drop refund DM failed:', error.message);
    }
  }

  if (!drop.messageId) return;

  try {
    const channel = await client.channels.fetch(drop.channelId);
    const message = await channel.messages.fetch(drop.messageId);
    await message.edit({
      embeds: [buildSliceEmbed(drop, 'expired')],
      components: [buildSliceRow(drop, 'expired')],
    });
  } catch (error) {
    console.error('Failed to update expired slice drop message:', error.message);
  }
}

async function resumeSliceDrops(client) {
  await ensureSliceDropsTable();
  for (const drop of await listSliceDrops()) {
    scheduleExpiry(client, drop.id, drop.expiresAt);
  }
}

async function execute(interaction) {
  const amount = parseAmount(interaction.options.getNumber('amount', true), MIN_SLICE_AMOUNT);
  const totalSlices = interaction.options.getInteger('slices', true);
  const distributionType = interaction.options.getString('type', true);
  const durationMs = parseDuration(interaction.options.getString('duration'));
  const rawNote = interaction.options.getString('note');
  const note = rawNote ? rawNote.replace(/\r?\n+/g, ' ').trim() : null;

  if (!(await safeDeferReply(interaction, { ephemeral: false }))) return;

  const fail = (description) =>
    safeEditReply(interaction, {
      embeds: [buildEmbed({ title: 'Slice Drop Failed ⚠️', description, color: 0xe74c3c })],
    });

  if (amount === null) {
    await fail(invalidAmountMessage(MIN_SLICE_AMOUNT));
    return;
  }

  if (durationMs === null) {
    await fail('Invalid duration. Use minutes or hours between 1m and 24h, for example 5m, 2h or 24h.');
    return;
  }

  if (!interaction.inGuild() || !interaction.channel || !interaction.channel.isTextBased()) {
    await fail('Slice drops can only be used in a server text channel.');
    return;
  }

  let sliceAmounts;
  try {
    sliceAmounts = generateSliceAmounts(amount, totalSlices, distributionType);
  } catch (error) {
    await fail(error.message);
    return;
  }

  const dropInput = {
    id: crypto.randomUUID(),
    host: { id: interaction.user.id, username: interaction.user.username },
    totalSats: amount,
    totalSlices,
    distributionType,
    note,
    sliceAmounts,
    channelId: interaction.channelId,
    expiresAt: new Date(Date.now() + durationMs),
  };

  let drop;
  try {
    drop = await createSliceDrop(dropInput);
  } catch (error) {
    const insufficient = error.message === 'Insufficient balance.';
    if (!insufficient) console.error('Failed to create slice drop:', error.message);
    await fail(
      insufficient
        ? `Insufficient balance. Needed ${formatSats(amount)}.`
        : 'Unable to reserve balance.'
    );
    return;
  }

  scheduleExpiry(interaction.client, drop.id, drop.expiresAt);

  const sent = await safeEditReply(interaction, {
    embeds: [buildSliceEmbed(drop, 'active')],
    components: [buildSliceRow(drop, 'active')],
  });

  if (!sent) {
    scheduleExpiry(interaction.client, drop.id, new Date());
    return;
  }

  try {
    const msg = await interaction.fetchReply();
    if (msg && msg.id) await setSliceDropMessage(drop.id, msg.id);
  } catch (error) {
    console.error('Failed to fetch slice drop reply:', error.message);
  }
}

async function handleSliceButton(interaction) {
  const dropId = interaction.customId.slice(SLICE_BUTTON_PREFIX.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const reply = (content) => interaction.editReply({ content });

  const current = await getSliceDrop(dropId);
  if (!current) {
    await reply('This slice drop has already ended.');
    return;
  }

  if (current.hostId === interaction.user.id) {
    await reply("You can't claim a slice from your own drop!");
    return;
  }

  if (await isBlocked(current.hostId, interaction.user.id)) {
    await reply('You cannot claim from this slice drop.');
    return;
  }

  const outcome = await claimSlice(dropId, {
    id: interaction.user.id,
    username: interaction.user.username,
  });

  if (outcome.status === 'ended') {
    await reply('Too late — all slices have already been claimed!');
    return;
  }

  if (outcome.status === 'is_host') {
    await reply("You can't claim a slice from your own drop!");
    return;
  }

  if (outcome.status === 'already_claimed') {
    await reply(
      `${EMOJI.slice} You already claimed **${formatSats(outcome.existing.amount)}** from this drop!`
    );
    return;
  }

  if (outcome.isFinished) {
    clearExpiry(dropId);
  }

  const avg = outcome.drop.totalSats / outcome.drop.totalSlices;
  const isLucky = outcome.drop.distributionType === 'random' && outcome.amount >= avg * 1.5;
  const icon = isLucky ? EMOJI.crown : EMOJI.slice;
  const headline = isLucky ? 'Lucky slice!' : 'Slice claimed!';

  await reply(
    `${icon} **${headline}** You grabbed **${formatSats(outcome.amount)}** from <@${outcome.drop.hostId}>'s drop.`
  );

  scheduleBoardUpdate(interaction.message, outcome.drop, outcome.isFinished);

  await sendDm(
    interaction.user,
    `${icon} You claimed **${formatSats(outcome.amount)}** from <@${outcome.drop.hostId}>'s slice drop!`
  );
}

module.exports = {
  SLICE_BUTTON_PREFIX,
  data,
  execute,
  handleSliceButton,
  resumeSliceDrops,
  parseDuration,
  buildProgressBar,
  buildSliceEmbed,
  buildSliceRow,
};
