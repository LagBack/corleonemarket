// ── Economic Engine (MySQL-backed) ───────────────────────────────────
// Handles daily maintenance fees, wealth taxes, and insufficient-fund stock liquidation.

const pool = require('./mysql');
const config = require('./economic-config');
const usersStore = require('./users-store');
const { cashOf, releaseForFee, isRetryable, retryDelay } = require('./socios');
const { logAdmin, TZ } = require('./admin-log');

// Hora (de Brasília) da cobrança automática. 0 = meia-noite, o mesmo momento de
// antes: o código usava 3h no relógio do servidor, que está em UTC.
const FEE_HOUR = (() => {
  const h = parseInt(process.env.FEE_HOUR_BRT, 10);
  return h >= 0 && h <= 23 ? h : 0;
})();
const DAY_MS = 86400000;
const MAX_ATTEMPTS = 5;

// ── Helpers ────────────────────────────────────────────────────────────

const BRT = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

/** Data (YYYY-MM-DD) e hora em Brasília, independente do fuso do servidor. */
function brtNow(date = new Date()) {
  const p = Object.fromEntries(BRT.formatToParts(date).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

function addDays(dayKey, n) {
  return new Date(Date.parse(dayKey) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Início do ciclo de imposto pelo calendário antigo; usado só na primeira execução. */
function legacyCycleStart(dayKey) {
  const yearStart = Date.parse(`${dayKey.slice(0, 4)}-01-01`) - DAY_MS;
  const dayOfYear = Math.round((Date.parse(dayKey) - yearStart) / DAY_MS);
  return addDays(dayKey, -(dayOfYear % config.wealthTaxCycleDays));
}

function formatCurrency(value) {
  return value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Compute a user's total net worth = cash balance + money reserved in slice proposals + portfolio market value.
 * A fatia de empresa em si não conta (regra do jogo), mas o dinheiro reservado conta: sem isso,
 * bastaria fazer uma proposta enorme antes da meia-noite e cancelar depois para não pagar a taxa.
 */
async function computeNetWorth(uid) {
  const user = await usersStore.getUserById(uid);
  if (!user) return { netWorth: 0, cash: 0, marketValue: 0 };

  // Portfolio market value from MySQL portfolios table
  const [pfRows] = await pool.query('SELECT sym, qty FROM portfolios WHERE user_id = ? AND qty > 0', [uid]);

  let mv = 0;
  for (const r of pfRows) {
    try {
      const [stockRows] = await pool.query('SELECT `price`, `status` FROM companies WHERE `sym` = ?', [r.sym]);
      if (stockRows.length && stockRows[0].status === 'active') mv += stockRows[0].price * r.qty;
    } catch(_) {} // company table may not exist yet during migration
  }

  // Log any orphaned holdings for this user (for audit/debugging)
  const allCompanies = await pool.query('SELECT `sym`, `status` FROM companies');
  const activeSyms = new Set(allCompanies[0].filter(c => c.status === 'active').map(c => c.sym));
  const orphanSyms = pfRows.filter(r => !activeSyms.has(r.sym)).map(r => r.sym);
  if (orphanSyms.length > 0) {
    console.warn(`⚠️ Orphaned portfolio for user ${uid}: holdings in [${orphanSyms.join(', ')}] — no matching active company`);
  }

  const netWorth = await cashOf(uid) + mv;
  return { netWorth: Math.round(netWorth * 100) / 100, cash: user.balance, marketValue: Math.round(mv * 100) / 100 };
}

/**
 * Liquidate a user's portfolio holdings proportionally to cover the given amount.
 * Shares are rounded down to integers (safe — never over-liquidates without adjustment).
 * If not enough shares exist to cover the fee, liquidates everything and returns what was covered.
 *
 * @param {string} uid - User ID
 * @param {number} amountNeeded - Amount to cover via stock liquidation
 * @returns {Promise<Array<{sym: string, qtyLiquidated: number, price: number, value: number}>>} Liquidation records
 */
async function liquidateStocksForFee(uid, amountNeeded, db = pool) {
  if (amountNeeded <= 0) return [];

  // Get user's active portfolio holdings with current prices
  const [pfRows] = await db.query(
    'SELECT p.sym, p.qty FROM portfolios p JOIN companies c ON p.sym = c.sym WHERE p.user_id = ? AND p.qty > 0 AND c.status = "active"',
    [uid]
  );

  if (!pfRows || pfRows.length === 0) return [];

  // Calculate total portfolio value for proportional allocation
  let totalPortfolioValue = 0;
  const holdingsWithPrice = pfRows.map(row => {
    const price = row.price || 0;
    const value = price * row.qty;
    totalPortfolioValue += value;
    return { sym: row.sym, qty: row.qty, price, value };
  });

  if (totalPortfolioValue <= 0) return [];

  // Cap at what's available
  const maxLiquidatable = totalPortfolioValue;
  const amountToCover = Math.min(amountNeeded, maxLiquidatable);

  const liquidations = [];
  let remainingAmount = amountToCover;

  // Calculate shares to liquidate proportionally for each holding
  for (const h of holdingsWithPrice) {
    if (remainingAmount <= 0) break;

    const proportionalShare = h.value / totalPortfolioValue; // e.g., 0.6667 for 66.67%
    const rawSharesNeeded = remainingAmount / h.price;

    // Round DOWN to whole shares (safe — never over-liquidates)
    let sharesToLiquidate = Math.floor(rawSharesNeeded);

    // Ensure we don't liquidate more than held
    sharesToLiquidate = Math.min(sharesToLiquidate, h.qty);

    if (sharesToLiquidate <= 0) continue;

    const liquidationValue = sharesToLiquidate * h.price;
    liquidations.push({
      sym: h.sym,
      qtyLiquidated: sharesToLiquidate,
      price: h.price,
      value: liquidationValue
    });

    remainingAmount -= liquidationValue;
  }

  // Handle rounding remainder: if we still haven't covered the full amount,
  // try adding 1 more share to each holding in order of largest price first
  if (remainingAmount > 0.01) {
    // Sort holdings by price descending to maximize coverage per extra share
    const sortedHoldings = [...holdingsWithPrice].sort((a, b) => b.price - a.price);

    for (const h of sortedHoldings) {
      if (remainingAmount <= 0.01) break;

      const availableShares = h.qty - liquidations.find(l => l.sym === h.sym)?.qtyLiquidated || h.qty;
      if (availableShares <= 0) continue;

      // If adding 1 share covers remaining amount, do it
      if (h.price >= remainingAmount && availableShares > 0) {
        const existing = liquidations.find(l => l.sym === h.sym);
        if (existing) {
          existing.qtyLiquidated += 1;
          existing.value += h.price;
        } else {
          liquidations.push({
            sym: h.sym,
            qtyLiquidated: 1,
            price: h.price,
            value: h.price
          });
        }
        remainingAmount -= h.price;
      }
    }
  }

  // If we STILL haven't covered the full amount due to rounding, try a second pass
  if (remainingAmount > 0.01) {
    const allHoldings = [...holdingsWithPrice].sort((a, b) => b.price - a.price);
    for (const h of allHoldings) {
      if (remainingAmount <= 0.01) break;
      const availableShares = h.qty - liquidations.find(l => l.sym === h.sym)?.qtyLiquidated || h.qty;
      if (availableShares > 0 && h.price >= remainingAmount) {
        const existing = liquidations.find(l => l.sym === h.sym);
        if (existing) {
          existing.qtyLiquidated += 1;
          existing.value += h.price;
        } else {
          liquidations.push({
            sym: h.sym,
            qtyLiquidated: 1,
            price: h.price,
            value: h.price
          });
        }
        remainingAmount -= h.price;
      }
    }
  }

  // Update portfolio quantities in database
  for (const liq of liquidations) {
    await db.query(
      'UPDATE portfolios SET qty = qty - ? WHERE user_id = ? AND sym = ? AND qty >= ?',
      [liq.qtyLiquidated, uid, liq.sym, liq.qtyLiquidated]
    );
  }

  // Clean up rows where quantity becomes zero or less
  await db.query(
    'DELETE FROM portfolios WHERE user_id = ? AND qty <= 0',
    [uid]
  );

  return liquidations;
}

/**
 * Cobra uma taxa de um usuário e grava o registro, tudo na mesma transação.
 * A chave única de economic_fees (usuário + tipo + dia/ciclo) garante uma só
 * cobrança, mesmo com várias cópias do servidor rodando ao mesmo tempo.
 *
 * @returns {Promise<null | { due: number, collected: number, stockLiquidated: Array }>}
 *          null quando o usuário já foi cobrado neste dia/ciclo.
 */
async function chargeUserFee(...args) {
  for (let attempt = 1; ; attempt++) {
    try { return await chargeUserFeeOnce(...args); }
    catch (e) { if (!isRetryable(e) || attempt >= 6) throw e; } // outro pedido mexeu no mesmo registro
    await retryDelay(attempt);
  }
}

async function chargeUserFeeOnce(user, feeType, due, netWorth, keyColumn, key) {
  const uid = String(user.id);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let recordId;
    try {
      const [ins] = await conn.query(
        `INSERT INTO economic_fees (\`user_id\`, \`fee_type\`, \`amount\`, \`net_worth\`, \`${keyColumn}\`, \`created_at\`)
         VALUES (?, ?, 0, ?, ?, ?)`,
        [uid, feeType, netWorth, key, Date.now()]
      );
      recordId = ins.insertId;
    } catch (e) {
      if (e.code !== 'ER_DUP_ENTRY') throw e;
      await conn.rollback();
      return null;
    }

    // Se o saldo livre não cobre, propostas abertas voltam para o saldo antes da cobrança
    await releaseForFee(conn, uid, due);
    const [rows] = await conn.query('SELECT balance FROM users WHERE id = ? FOR UPDATE', [uid]);
    if (!rows.length) { await conn.rollback(); return null; }

    // Caixa primeiro; o que faltar sai das ações
    const cash = Math.min(due, Math.max(0, rows[0].balance));
    if (cash > 0) await conn.query('UPDATE users SET balance = balance - ? WHERE id = ?', [cash, uid]);
    const stockLiquidated = due - cash > 0.01 ? await liquidateStocksForFee(uid, due - cash, conn) : [];

    const collected = Math.round((cash + stockLiquidated.reduce((sum, l) => sum + l.value, 0)) * 100) / 100;
    await conn.query('UPDATE economic_fees SET amount = ? WHERE id = ?', [collected, recordId]);
    await conn.commit();
    return { due, collected, stockLiquidated };
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

/** Cobra todos os usuários e registra cada cobrança no log administrativo. */
async function chargeAll({ label, feeType, keyColumn, key, isExempt, calculate }) {
  const [users] = await pool.query('SELECT id, nick, name FROM users');
  const result = { charged: 0, unpaid: 0, already: 0, exempt: 0, errors: 0, total: 0 };

  for (const user of users) {
    const who = user.nick || user.name;
    try {
      const { netWorth } = await computeNetWorth(user.id);
      const due = isExempt(netWorth) ? 0 : calculate(netWorth);
      if (due <= 0) { result.exempt++; continue; }

      const r = await chargeUserFee(user, feeType, due, netWorth, keyColumn, key);
      if (!r) { result.already++; continue; }

      const missing = r.due - r.collected;
      const complete = missing <= 0.01;
      if (complete) result.charged++; else result.unpaid++;
      result.total += r.collected;
      await logAdmin(`${label}: ${who} — cobrado R$${formatCurrency(r.collected)}` +
        (complete ? '' : ` de R$${formatCurrency(r.due)} ⚠️ faltou R$${formatCurrency(missing)} (sem caixa)`) +
        ` | patrimônio: R$${formatCurrency(netWorth)}`);
    } catch (e) {
      result.errors++;
      console.error(`${label}: erro ao cobrar ${who}:`, e.message);
      await logAdmin(`❌ ${label}: ERRO ao cobrar ${who} — ${e.message}`);
    }
  }
  return result;
}

// ── Main Economic Functions ────────────────────────────────────────────

/** Taxa diária. Cada usuário é cobrado no máximo uma vez por dia (Brasília). */
async function chargeDailyMaintenance(day = brtNow().day) {
  return chargeAll({
    label: '📋 Taxa diária', feeType: 'daily_maintenance', keyColumn: 'day_key', key: day,
    isExempt: nw => nw <= 1_000_000,
    calculate: nw => config.calculateDailyMaintenance(nw),
  });
}

/** Imposto patrimonial. `key` é a data em que o ciclo foi cobrado. */
async function chargeWealthTax(key = brtNow().day) {
  return chargeAll({
    label: '🏛️ Imposto patrimonial', feeType: 'wealth_tax', keyColumn: 'cycle_key', key,
    isExempt: nw => nw < 5_000_000,
    calculate: nw => config.calculateWealthTax(nw),
  });
}

// ── Agendamento ────────────────────────────────────────────────────────
// Cada execução concluída deixa uma marca (amount 0) em economic_fees com user_id
// 'system': 'daily_run' por dia e 'wealth_tax_run' por ciclo. O prefixo 'wealth_tax'
// importa: a v8.2.4 procura por ele ao ligar e, sem achar um ciclo recente, cobra o
// imposto na hora. Assim, voltar para ela não dispara essa cobrança.

async function lastRun(type, column) {
  const [rows] = await pool.query(
    `SELECT \`${column}\` AS runKey FROM economic_fees
     WHERE user_id = 'system' AND fee_type = ? ORDER BY \`${column}\` DESC LIMIT 1`, [type]);
  return rows[0] || null;
}

/** Devolve true só para a cópia do servidor que gravou a marca primeiro. */
async function markRun(type, column, key) {
  const [r] = await pool.query(
    `INSERT IGNORE INTO economic_fees (\`user_id\`, \`fee_type\`, \`amount\`, \`net_worth\`, \`${column}\`, \`created_at\`)
     VALUES ('system', ?, 0, 0, ?, ?)`, [type, key, Date.now()]);
  return r.affectedRows > 0;
}

const JOBS = [
  {
    type: 'daily_run', column: 'day_key', feeType: 'daily_maintenance', name: 'Cobrança da taxa diária',
    baseline: day => day, everyDays: () => 1, charge: chargeDailyMaintenance,
  },
  {
    type: 'wealth_tax_run', column: 'cycle_key', feeType: 'wealth_tax', name: 'Cobrança do imposto patrimonial',
    baseline: legacyCycleStart, everyDays: () => Math.max(1, Math.floor(config.wealthTaxCycleDays)), charge: chargeWealthTax,
  },
];

let running = false;
const attempts = {};

/** Chamado a cada minuto pelo simulador. Só cobra o que estiver pendente hoje. */
async function runScheduledFees(date = new Date()) {
  if (running) return;
  running = true;
  try {
    const { day, hour } = brtNow(date);
    for (const job of JOBS) {
      const last = await lastRun(job.type, job.column);
      if (!last) {
        // Primeira execução desta versão: o período atual já foi cobrado pela
        // versão antiga (sem registro). Marca e começa a cobrar no próximo.
        const start = job.baseline(day);
        if (await markRun(job.type, job.column, start)) {
          const first = addDays(start, job.everyDays()).split('-').reverse().join('/');
          await logAdmin(`✅ ${job.name} automática ativada. Primeira em ${first}, às ${String(FEE_HOUR).padStart(2, '0')}:00 de Brasília`);
        }
        continue;
      }
      // Dias perdidos com o servidor desligado NÃO são cobrados retroativamente.
      if (hour < FEE_HOUR || day < addDays(last.runKey, job.everyDays())) continue;

      const r = await job.charge(day);
      const tryKey = job.type + day;
      attempts[tryKey] = (attempts[tryKey] || 0) + 1;
      if (r.errors && attempts[tryKey] < MAX_ATTEMPTS) continue; // tenta de novo no próximo minuto

      const [[sum]] = await pool.query(
        `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM economic_fees WHERE fee_type = ? AND \`${job.column}\` = ?`,
        [job.feeType, day]);
      if (await markRun(job.type, job.column, day)) {
        await logAdmin(`✅ ${job.name} concluída: ${sum.n} jogador(es), total R$${formatCurrency(Number(sum.total))}` +
          (r.errors ? ` — ${r.errors} com erro` : ''));
      }
    }
  } finally {
    running = false;
  }
}

/** Última cobrança de fato registrada e data da próxima, para o painel econômico. */
async function getSchedule() {
  const { day } = brtNow();
  const out = { hour: FEE_HOUR };
  for (const job of JOBS) {
    const last = await lastRun(job.type, job.column);
    const next = last ? addDays(last.runKey, job.everyDays()) : null;
    const [[charge]] = await pool.query('SELECT MAX(created_at) AS at FROM economic_fees WHERE fee_type = ?', [job.feeType]);
    out[job.type] = {
      lastAt: charge.at ? Number(charge.at) : null,
      nextDay: next && next < day ? day : next,
    };
  }
  return out;
}

module.exports = {
  chargeDailyMaintenance,
  chargeWealthTax,
  runScheduledFees,
  getSchedule,
  computeNetWorth,
  formatCurrency,
};
