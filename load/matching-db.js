/**
 * Read-only (plus share grants for the seed) helpers against the LOCAL load database.
 * Used by seed-matching.js and run-matching.js. Refuses any database whose name does not
 * contain "load" or "test".
 */
const { execFileSync } = require('child_process');

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: String(process.env.DB_PORT || 5433),
  name: process.env.DB_NAME || 'prediction_market_load',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'secret',
};

if (!/(load|test)/i.test(DB.name)) {
  throw new Error(`refusing: DB_NAME must contain 'load' or 'test' (got ${DB.name})`);
}

function sql(query) {
  return execFileSync(
    'psql',
    ['-h', DB.host, '-p', DB.port, '-U', DB.user, '-d', DB.name, '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-tAc', query],
    { env: { ...process.env, PGPASSWORD: DB.password }, encoding: 'utf8' }
  ).trim();
}

/**
 * WX conservation (same definition as cashInSystem() in backend/test/integration/concurrency.test.ts):
 *
 *   WX_total = Σ balances.available_cash + Σ balances.reserved_cash + Σ markets.liquidity_total
 *
 * Trading must leave WX_total unchanged because:
 *   - a BUY-vs-SELL fill moves cash between buyer, seller and the "exchange" fee sink, all of
 *     which live in `balances`;
 *   - a complementary YES+NO mint (if it happens) moves 1.0 WX per pair from the buyers into
 *     `markets.liquidity_total`, and any spread/fees to "exchange". The sum is still the same.
 * Fees never leave the ledger.
 */
function snapshot() {
  const raw = sql(`
    SELECT json_build_object(
      'wx_available',  (SELECT COALESCE(SUM(available_cash), 0) FROM balances),
      'wx_reserved',   (SELECT COALESCE(SUM(reserved_cash), 0) FROM balances),
      'wx_collateral', (SELECT COALESCE(SUM(liquidity_total), 0) FROM markets),
      'wx_total',      (
                         (SELECT COALESCE(SUM(available_cash), 0) + COALESCE(SUM(reserved_cash), 0) FROM balances)
                         + (SELECT COALESCE(SUM(liquidity_total), 0) FROM markets)
                       ),
      'neg_balances',  (SELECT count(*) FROM balances
                          WHERE available_cash < -1e-8 OR reserved_cash < -1e-8
                             OR available < -1e-8 OR reserved < -1e-8 OR total < -1e-8),
      'neg_positions', (SELECT count(*) FROM positions
                          WHERE quantity < -1e-8 OR reserved_quantity < -1e-8
                             OR reserved_quantity > quantity + 1e-8),
      'trades',        (SELECT count(*) FROM trades),
      'trade_qty',     (SELECT COALESCE(SUM(quantity), 0) FROM trades),
      'trade_value',   (SELECT COALESCE(SUM(total_value), 0) FROM trades),
      'trade_fees',    (SELECT COALESCE(SUM(fee), 0) FROM trades)
    );
  `);
  return JSON.parse(raw);
}

function giveYesShares(userId, marketId, quantity, averagePrice = 0.5) {
  if (!/^[0-9a-f-]{36}$/i.test(userId) || !/^[0-9a-f-]{36}$/i.test(marketId)) {
    throw new Error('giveYesShares: ids must be UUIDs');
  }
  const qty = Number(quantity);
  const px = Number(averagePrice);
  if (!(qty > 0) || !(px > 0 && px < 1)) throw new Error('giveYesShares: bad quantity/price');
  sql(`
    INSERT INTO positions (
      user_id, market_id, side, quantity, reserved_quantity,
      average_price, total_invested, realized_pnl, unrealized_pnl, trade_count, version
    ) VALUES (
      '${userId}', '${marketId}', 'yes',
      ${qty.toFixed(8)}, 0, ${px.toFixed(8)}, ${(qty * px).toFixed(8)}, 0, 0, 0, 0
    );
  `);
}

module.exports = { sql, snapshot, giveYesShares, DB };
