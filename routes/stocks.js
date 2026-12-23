const router     = require('express').Router();
const pool       = require('../data/mysql');
const usersStore = require('../data/users-store');
const { requireMod, requireAdmin } = require('../middleware/auth');
const { logAdmin } = require('../data/admin-log');
const { setOwnersByAdmin, setFounderIfMissing, closeCompany } = require('../data/socios');

// ── helpers ───────────────────────────────────────────────────────

/**
 * Calculate cost basis for a user's holdings in a symbol using FIFO purchase history.
 */
async function calcCostBasis(userId, sym, db) {
  const [buys] = await db.query(
    'SELECT qty, total FROM transactions WHERE uid = ? AND type = "buy" AND sym = ? ORDER BY ts ASC',
    [userId, sym.toUpperCase()]
  );
  if (buys.length === 0) return 0;

  const [portfolio] = await db.query(
    'SELECT qty FROM portfolios WHERE user_id = ? AND sym = ? AND qty > 0 LIMIT 1',
    [userId, sym.toUpperCase()]
  );
  const remainingQty = portfolio.length > 0 ? portfolio[0].qty : 0;
  if (remainingQty <= 0) return 0;

  // FIFO: account for any sells against earliest buys
  const [sells] = await db.query(
    'SELECT qty FROM transactions WHERE uid = ? AND type = "sell" AND sym = ? ORDER BY ts ASC',
    [userId, sym.toUpperCase()]
  );
  let sellAccum = sells.reduce((s, x) => s + x.qty, 0);

  // Simple proportional refund: totalPaid/totalBought * remainingQty
  const totalBought = buys.reduce((s, b) => s + b.qty, 0);
  const totalPaid = buys.reduce((s, b) => s + b.total, 0);
  if (totalBought === 0) return 0;

  const pricePerShare = totalPaid / totalBought;
  return Math.round(pricePerShare * remainingQty * 100) / 100;
}

/** Devolve a um acionista o que ele pagou pelas ações. O saldo já vem travado, na mesma transação do resto. */
async function refundHolder(conn, userId, sym) {
  const [[h]] = await conn.query(
    'SELECT p.qty, u.nick, u.name FROM portfolios p JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND p.sym = ? AND p.qty > 0', [userId, sym]);
  const amount = h ? await calcCostBasis(userId, sym, conn) : 0;
  if (amount <= 0.01) return null;
  await conn.query('UPDATE users SET `balance` = `balance` + ? WHERE `id` = ?', [amount, userId]);
  await conn.query('DELETE FROM portfolios WHERE `user_id` = ? AND `sym` = ?', [userId, sym]);
  return { userId, amount, sym, qty: h.qty, userName: h.nick || h.name };
}

async function getStock(sym) {
  const [rows] = await pool.query('SELECT * FROM companies WHERE `sym` = ?', [sym.toUpperCase()]);
  return rows[0] || null;
}

async function getOwners(sym) {
  const [rows] = await pool.query(
    'SELECT co.user_id, c.nick, c.name, co.pct FROM company_owners co JOIN users c ON c.id = co.user_id WHERE co.sym = ?',
    [sym.toUpperCase()]
  );
  return rows.map(r => ({ userId: r.user_id, name: r.nick || r.name, pct: r.pct }));
}

// 10%, com folga para o arredondamento: 100% divididos em fatias podem somar 10.000000000000002
const MAX_OWNERS_PCT = 10 + 1e-6;

async function validateOwners(owners) {
  if (!Array.isArray(owners) || owners.length === 0) return [];
  const allUsers = await usersStore.getAllUsers();
  let totalPct = 0;
  const seen = new Set();
  const validatedOwners = [];
  for (const o of owners) {
    if (!o.userId || !o.pct) continue;
    if (seen.has(o.userId)) throw new Error(`Usuário duplicado: ${o.userId}`);
    const u = allUsers.find(x => x.id === o.userId);
    if (!u) throw new Error(`Usuário não encontrado: ${o.userId}`);
    const pct = parseFloat(o.pct);
    if (isNaN(pct) || pct <= 0 || pct > MAX_OWNERS_PCT)
      throw new Error(`Porcentagem inválida para ${u.nick || u.name}. Máx 10%.`);
    totalPct += pct;
    seen.add(o.userId);
    validatedOwners.push({ userId: o.userId, name: u.nick || u.name, pct });
  }
  if (totalPct > MAX_OWNERS_PCT)
    throw new Error(`Total de porcentagens (${totalPct.toFixed(3)}%) excede o limite de 10%.`);
  return validatedOwners;
}

// ── Routes ───────────────────────────────────────────────────────

// GET /api/stocks
router.get('/', async (_req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM companies');
    // Attach owners to each stock (same shape as lowdb used to return)
    const stocksWithOwners = [];
    for (const s of rows) {
      const owners = await getOwners(s.sym);
      stocksWithOwners.push({ ...s, priceHistory: typeof s.price_history === 'string' ? JSON.parse(s.price_history) : (s.price_history || []), owners });
    }
    res.json(stocksWithOwners);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/stocks — create with optional multi-owner config
router.post('/', requireMod, async (req, res) => {
  const { sym, name, sector, desc, price, shares, vol, status, owners } = req.body;
  if (!sym || !name || !price || !shares)
    return res.status(400).json({ error: 'Campos obrigatórios: sym, name, price, shares.' });

  const clean = String(sym).trim().toUpperCase();
  if (!/^[A-Z]{3,5}\d{1,2}$/.test(clean))
    return res.status(400).json({ error: 'Código inválido. Use formato XPTO3.' });

  try {
    const existing = await getStock(clean);
    if (existing) return res.status(409).json({ error: 'Código já existe.' });

    const validatedOwners = owners ? await validateOwners(owners) : [];

    const p  = parseFloat(price);
    const now = Date.now();

    // Single-line INSERT with all values as parameters (no inline defaults mixed with ? placeholders)
    await pool.query(
      'INSERT INTO companies (`sym`,`name`,`sector`,`desc`,`price`,`open`,`shares`,`vol`,`status`,`demand`,`supply`,`volume`,`buys`,`sells`,`day_open`,`day_high`,`day_low`,`day_reset_at`,`total_revenue`,`price_history`,`created`,`updated`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [clean, name, sector || 'Outros', desc || '', p, p, parseInt(shares), parseFloat(vol) || 0.015, status || 'active', 0.5, 0.5, 0, 0, 0, p, p, p, now, 0, null, now, now]
    );

    // Save owners
    if (validatedOwners.length > 0) {
      for (const o of validatedOwners) {
        await pool.query('INSERT INTO company_owners (`sym`,`user_id`,`pct`,`created_at`) VALUES (?,?,?,?)', [clean, o.userId, o.pct, now]);
      }
      await setFounderIfMissing(pool, clean);
    }

    // Log admin event
    await logAdmin(`Ativo ${clean} criado por ${req.session.userId}`);
    res.json({ ok: true, stock: { sym: clean } });
  } catch(e) {
    if (e.message.includes('Duplicate entry')) return res.status(409).json({ error: 'Código já existe.' });
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/stocks/:sym — edit
router.put('/:sym', requireMod, async (req, res) => {
  const sym = req.params.sym.toUpperCase();
  const s = await getStock(sym);
  if (!s) return res.status(404).json({ error: 'Ativo não encontrado.' });

  const { name, sector, desc, vol, status, pricePct, owners, ownersBase } = req.body;
  const updates = {};
  if (name)          updates.name   = name;
  if (sector !== undefined) updates.sector = sector;
  if (desc !== undefined)      updates.desc     = desc;
  if (vol !== undefined)       updates.vol        = parseFloat(vol);
  if (status)         updates.status = status;
  if (pricePct && !isNaN(parseFloat(pricePct)))
    updates.price = Math.max(0.01, Math.round(s.price * (1 + parseFloat(pricePct) / 100) * 100) / 100);

  try {
    // Antes do resto: se os sócios mudaram com a tela aberta, nada é salvo
    const ownersChanged = owners !== undefined && await setOwnersByAdmin(sym, await validateOwners(owners), ownersBase, req.session.userId);

    const setClauses = [];
    const values = [];
    for (const [k, v] of Object.entries(updates)) {
      setClauses.push("\`" + k.replace(/`/g, '') + "\` = ?");
      values.push(v);
    }
    setClauses.push('`updated` = ?');
    values.push(Date.now());
    values.push(sym);
    const [result] = await pool.query(`UPDATE companies SET ${setClauses.join(', ')} WHERE \`sym\` = ?`, values);
    if (!result.affectedRows) throw new Error('Nada foi salvo. Tente de novo.');

    const ownerNote = ownersChanged
      ? ` | Donos: ${(await getOwners(sym)).map(o => `${o.name}(${o.pct}%)`).join(', ')}`
      : '';
    await logAdmin(`Ativo ${sym} editado por ${req.session.userId}${ownerNote}`);

    const updated = await getStock(sym);
    res.json({ ok: true, stock: updated });
  } catch(e) {
    res.status(400).json({ error: e.message });
  }
});

// DELETE /api/stocks/:sym — admin only (soft delete: marks as 'deleted', refunds holders, cleans up)
router.delete('/:sym', requireAdmin, async (req, res) => {
  try {
    const s = await getStock(req.params.sym);
    if (!s) return res.status(404).json({ error: 'Ativo não encontrado.' });
    const sym = s.sym.toUpperCase();
    const refunds = await closeCompany(sym, req.session.userId, (conn, id) => refundHolder(conn, id, sym));
    for (const r of refunds) await logAdmin(`ORPHAN CLEANUP: Refunded R$${r.amount.toFixed(2)} to ${r.userName} for ${sym} (${r.qty} shares) — auto-refund on company deletion`);
    if (refunds.length) await logAdmin(`Ativo ${sym} DESATIVADO com auto-refundo — R$${refunds.reduce((a, r) => a + r.amount, 0).toFixed(2)} refunded to ${refunds.length} user(s)`);
    res.json({ ok: true, refundInfo: refunds.length ? refunds : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
