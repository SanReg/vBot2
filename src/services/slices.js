const crypto = require('crypto');
const { pool, query } = require('../db');
const { upsertUserTx, debitBalanceTx } = require('./wallet');

function toHundredths(amount) {
  return Math.round(Number(amount) * 100);
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Generates exact 2-decimal slice amounts whose sum equals totalSats.
// Every slice is guaranteed to be at least 0.01 sats.
function generateSliceAmounts(totalSats, totalSlices, distributionType) {
  const totalH = toHundredths(totalSats);
  if (totalSlices < 1 || totalH < totalSlices) {
    throw new Error('Total amount is too small to split across that many slices.');
  }

  let slicesH;
  if (distributionType === 'even') {
    const baseH = Math.floor(totalH / totalSlices);
    const remainderH = totalH - baseH * totalSlices;
    slicesH = Array.from({ length: totalSlices }, (_, index) =>
      index < remainderH ? baseH + 1 : baseH
    );
  } else {
    // Classic double-mean red packet split, then shuffled so click order has equal odds.
    slicesH = [];
    let remainingH = totalH;
    for (let i = 0; i < totalSlices - 1; i += 1) {
      const remainingCount = totalSlices - i;
      const maxH = Math.min(
        remainingH - (remainingCount - 1),
        Math.floor((remainingH / remainingCount) * 2)
      );
      const pickH = maxH <= 1 ? 1 : crypto.randomInt(1, maxH + 1);
      slicesH.push(pickH);
      remainingH -= pickH;
    }
    slicesH.push(remainingH);
  }

  return shuffle(slicesH).map((h) => h / 100);
}

function toSliceDrop(row) {
  const claims = Array.isArray(row.claims) ? row.claims : [];
  return {
    id: row.id,
    hostId: row.host_id,
    hostUsername: row.host_username,
    totalSats: Number(row.total_sats),
    remainingSats: Number(row.remaining_sats),
    totalSlices: row.total_slices,
    distributionType: row.distribution_type,
    note: row.note,
    sliceAmounts: (row.slice_amounts || []).map(Number),
    claims: claims.map((c) => ({
      userId: c.userId,
      username: c.username,
      amount: Number(c.amount),
    })),
    channelId: row.channel_id,
    messageId: row.message_id,
    expiresAt: new Date(row.expires_at),
  };
}

async function ensureSliceDropsTable() {
  await query(`
    create table if not exists slice_drops (
      id uuid primary key,
      host_id text not null,
      host_username text not null,
      total_sats numeric(20,2) not null,
      remaining_sats numeric(20,2) not null,
      total_slices integer not null,
      distribution_type text not null,
      note text,
      slice_amounts numeric(20,2)[] not null,
      claims jsonb not null default '[]'::jsonb,
      channel_id text not null,
      message_id text,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `);
}

// Debits the host and persists the slice drop in a single transaction.
async function createSliceDrop({
  id,
  host,
  totalSats,
  totalSlices,
  distributionType,
  note,
  sliceAmounts,
  channelId,
  expiresAt,
}) {
  const clientDb = await pool.connect();

  try {
    await clientDb.query('begin');
    await debitBalanceTx(
      clientDb,
      host.id,
      host.username,
      totalSats,
      `slice:out:${totalSlices}`
    );
    const inserted = await clientDb.query(
      `insert into slice_drops
        (id, host_id, host_username, total_sats, remaining_sats, total_slices, distribution_type, note, slice_amounts, channel_id, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning *`,
      [
        id,
        host.id,
        host.username,
        totalSats,
        totalSats,
        totalSlices,
        distributionType,
        note || null,
        sliceAmounts,
        channelId,
        expiresAt,
      ]
    );
    await clientDb.query('commit');
    return toSliceDrop(inserted.rows[0]);
  } catch (error) {
    await clientDb.query('rollback');
    throw error;
  } finally {
    clientDb.release();
  }
}

async function setSliceDropMessage(id, messageId) {
  await query('update slice_drops set message_id = $1 where id = $2', [messageId, id]);
}

async function getSliceDrop(id) {
  const result = await query('select * from slice_drops where id = $1', [id]);
  return result.rows[0] ? toSliceDrop(result.rows[0]) : null;
}

async function listSliceDrops() {
  const result = await query('select * from slice_drops');
  return result.rows.map(toSliceDrop);
}

// Atomically claims the next slice for user. Locks the drop row so concurrent clicks stay serialized.
async function claimSlice(id, user) {
  const clientDb = await pool.connect();

  try {
    await clientDb.query('begin');
    const result = await clientDb.query('select * from slice_drops where id = $1 for update', [id]);

    if (result.rowCount === 0) {
      await clientDb.query('rollback');
      return { status: 'ended' };
    }

    const drop = toSliceDrop(result.rows[0]);

    if (drop.hostId === user.id) {
      await clientDb.query('rollback');
      return { status: 'is_host', drop };
    }

    const existing = drop.claims.find((claim) => claim.userId === user.id);
    if (existing) {
      await clientDb.query('rollback');
      return { status: 'already_claimed', existing, drop };
    }

    const nextIndex = drop.claims.length;
    if (nextIndex >= drop.totalSlices || nextIndex >= drop.sliceAmounts.length) {
      await clientDb.query('rollback');
      return { status: 'ended' };
    }

    const sliceAmount = drop.sliceAmounts[nextIndex];
    const nextClaims = [
      ...drop.claims,
      { userId: user.id, username: user.username, amount: sliceAmount },
    ];
    const nextRemainingH = Math.max(
      0,
      toHundredths(drop.remainingSats) - toHundredths(sliceAmount)
    );
    const nextRemaining = nextRemainingH / 100;
    const isFinished = nextClaims.length >= drop.totalSlices;

    await upsertUserTx(clientDb, user.id, user.username);
    await clientDb.query(
      'update users set balance_sats = balance_sats + $1 where discord_id = $2',
      [sliceAmount, user.id]
    );
    await clientDb.query(
      'insert into balance_ledger (discord_id, delta_sats, reason) values ($1, $2, $3)',
      [user.id, sliceAmount, `slice:from:${drop.hostId}`]
    );

    if (isFinished) {
      await clientDb.query('delete from slice_drops where id = $1', [id]);
    } else {
      await clientDb.query(
        'update slice_drops set remaining_sats = $2, claims = $3::jsonb where id = $1',
        [id, nextRemaining, JSON.stringify(nextClaims)]
      );
    }

    await clientDb.query('commit');
    return {
      status: 'claimed',
      amount: sliceAmount,
      isFinished,
      drop: {
        ...drop,
        remainingSats: isFinished ? 0 : nextRemaining,
        claims: nextClaims,
      },
    };
  } catch (error) {
    await clientDb.query('rollback');
    throw error;
  } finally {
    clientDb.release();
  }
}

// Atomically settles an expired drop and refunds any unclaimed sats back to the host.
async function refundSliceDrop(id) {
  const clientDb = await pool.connect();

  try {
    await clientDb.query('begin');
    const deleted = await clientDb.query(
      'delete from slice_drops where id = $1 returning *',
      [id]
    );

    if (deleted.rowCount === 0) {
      await clientDb.query('rollback');
      return null;
    }

    const drop = toSliceDrop(deleted.rows[0]);
    if (drop.remainingSats > 0) {
      await clientDb.query(
        'update users set balance_sats = balance_sats + $1 where discord_id = $2',
        [drop.remainingSats, drop.hostId]
      );
      await clientDb.query(
        'insert into balance_ledger (discord_id, delta_sats, reason) values ($1, $2, $3)',
        [drop.hostId, drop.remainingSats, 'slice:reversal']
      );
    }

    await clientDb.query('commit');
    return drop;
  } catch (error) {
    await clientDb.query('rollback');
    throw error;
  } finally {
    clientDb.release();
  }
}

module.exports = {
  generateSliceAmounts,
  ensureSliceDropsTable,
  createSliceDrop,
  setSliceDropMessage,
  getSliceDrop,
  listSliceDrops,
  claimSlice,
  refundSliceDrop,
};
