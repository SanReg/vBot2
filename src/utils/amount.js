// Balances hold sats with up to two decimal places. Arithmetic goes through whole
// hundredths so it stays exact (plain JS decimals would give 0.1 + 0.2 = 0.30000000000000004).
const MIN_AMOUNT = 0.01;
const MAX_AMOUNT = 1e12;

function invalidAmountMessage(minAmount = MIN_AMOUNT) {
  return `Amount must be at least ${minAmount} and have at most 2 decimal places.`;
}

const INVALID_AMOUNT_MESSAGE = invalidAmountMessage(MIN_AMOUNT);

function toHundredths(amount) {
  return Math.round(Number(amount) * 100);
}

// Returns the amount if it is within range and has at most two decimals, otherwise null.
function parseAmount(value, minAmount = MIN_AMOUNT) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < minAmount || amount > MAX_AMOUNT) return null;

  const hundredths = amount * 100;
  if (Math.abs(hundredths - Math.round(hundredths)) > 1e-6) return null;
  return Math.round(hundredths) / 100;
}

function multiplyAmount(amount, count) {
  return (toHundredths(amount) * count) / 100;
}

module.exports = {
  MIN_AMOUNT,
  INVALID_AMOUNT_MESSAGE,
  invalidAmountMessage,
  parseAmount,
  multiplyAmount,
};
