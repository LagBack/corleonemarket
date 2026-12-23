const router      = require('express').Router();
const pool        = require('../data/mysql');
const usersStore  = require('../data/users-store');
const { photoUrlForUser, hasAnyPhoto } = require('../data/user-serialize');
const { requireAuth }     = require('../middleware/auth');
const { normalizeRole } = require('../data/roles');
const { computeTier }    = require('../data/tiers');
const econConfig         = require('../data/economic-config');
const { logAdmin } = require('../data/admin-log');
const { withTx, lockUsers, reservedMap, reservedOf, modeNow, changed } = require('../data/socios');

const refuse = (httpStatus, message) => Object.assign(new Error(message), { httpStatus });

// ── helpers ───────────────────────────────────────────────────────

async function getStock(sym) {
  const [rows] = await pool.query('SELECT * FROM companies WHERE `sym` = ?', [sym.toUpperCase()]);
  return rows[0] || null;
}

async function getPortfolio(uid) {
  const [rows] = await pool.query(
    'SELECT sym, qty FROM portfolios WHERE user_id = ? AND qty > 0',
    [uid]
  );
  const pf = {};
  (rows || []).forEach(r => { if (r?.sym) pf[r.sym.toUpperCase()] = r.qty; });
  return pf;
}

async function getUserTransactions(uid) {
  const [rows] = await pool.query(
    'SELECT * FROM transactions WHERE `uid` = ? ORDER BY `ts` DESC',
    [uid]
  );
  return rows;
}

// ── Routes ────────────────────────────────────────────────────────

// GET /api/market/state
router.get('/state', async (req, res) => {
  try {
    const [stocks] = await pool.query('SELECT * FROM companies WHERE `status` != "deleted"');
    const [marketRows] = await pool.query('SELECT * FROM market_state WHERE `id` = 1');
    const market = marketRows[0] || { open: 1 };
    const open = !!market.open;

    const ibcx = stocks.length
      ? stocks.reduce((a, s) => a + (s.price / s.open * 1000), 0) / stocks.length
      : 1000;
    const totalVol = stocks.reduce((a, s) => a + (s.volume || 0) * (s.price || 0), 0);

    // Return stocks without price_history in the response (same as lowdb's destructuring pattern)
    const stocksLite = stocks.map(({ price_history, ...s }) => s);
    res.json({ stocks: stocksLite, open, ibcx, totalVol, slices: await modeNow() });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/market/history/:sym
router.get('/history/:sym', async (req, res) => {
  try {
    const sym = req.params.sym.toUpperCase();
    const stock = await getStock(sym);
    if (!stock) return res.status(404).json({ error: 'Ativo não encontrado' });
    const history = typeof stock.price_history === 'string' ? JSON.parse(stock.price_history) : (stock.price_history || []);
    res.json({ sym, history });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/market/portfolio
router.get('/portfolio', requireAuth, async (req, res) => {
  try {
    const uid  = req.session.userId;
    const user = await usersStore.getUserById(uid);
    if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
    const pf  = await getPortfolio(uid);
    const txs = await getUserTransactions(uid);

    // Detect orphans for this user's portfolio
    const [activeStockRows] = await pool.query('SELECT `sym` FROM companies WHERE `status` = "active"');
    // MUST use toUpperCase() for comparison — portfolio stores UPPERCASE symbols
    const activeSyms = new Set((activeStockRows || []).map(s => s?.sym ? s.sym.toUpperCase() : null).filter(Boolean));
    let orphanQty = 0;
    const orphans = [];
    Object.entries(pf).forEach(([sym, qty]) => {
      if (!activeSyms.has(sym)) {
        orphanQty += qty;
        orphans.push({ sym, qty });
      }
    });

    res.json({ user: usersStore.safeUser(user), reserved: await reservedOf(uid), portfolio: pf, transactions: txs, orphanQty, orphans: orphans.length > 0 ? orphans : undefined });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /api/market/order
router.post('/order', requireAuth, async (req, res) => {
  try {
    const [marketRows] = await pool.query('SELECT * FROM market_state WHERE `id` = 1');
    const market = marketRows[0] || { open: 1 };
    if (!market.open)
      return res.status(403).json({ error: 'Mercado está fechado.' });

    const { type, qty } = req.body;
    const sym = String(req.body.sym || '').toUpperCase();
    const quantity = parseInt(qty, 10);
    if (!sym || !type || !quantity || quantity < 1)
      return res.status(400).json({ error: 'Parâmetros inválidos.' });
    if (!/^[A-Z0-9]{1,10}$/.test(sym)) // com acento, o banco acharia a empresa e gravaria o código errado
      return res.status(404).json({ error: 'Ativo não encontrado.' });
    if (type !== 'buy' && type !== 'sell')
      return res.status(400).json({ error: 'Tipo de ordem inválido.' });

    const uid = req.session.userId;

    const ownersOf = c => c.query('SELECT `user_id`, `pct` FROM company_owners WHERE `sym` = ? ORDER BY `user_id`', [sym]).then(r => r[0]);

    // Saldo, carteira, taxa e repasse aos sócios na mesma transação. O saldo e as cotas
    // são lidos com trava: ordens enviadas ao mesmo tempo esperam a vez.
    const done = await withTx(async (conn, owners) => {
      const users = await lockUsers(conn, [uid, ...owners.map(o => o.user_id)]);
      const user = users[uid];
      if (!user) throw refuse(404, 'Usuário não encontrado.');

      const [[stock]] = await conn.query('SELECT * FROM companies WHERE `sym` = ? FOR UPDATE', [sym]);
      if (!stock) throw refuse(404, 'Ativo não encontrado.');
      if (stock.status !== 'active') throw refuse(403, 'Ativo suspenso.');

      const total = Math.round(stock.price * quantity * 100) / 100;
      const fee   = econConfig.calculateTradingFee(total, type);
      const [[pfRow]] = await conn.query('SELECT `qty` FROM portfolios WHERE `user_id` = ? AND `sym` = ? FOR UPDATE', [uid, sym]);
      const owned = pfRow ? pfRow.qty : 0;

      if (type === 'buy') {
        if (user.balance < total + fee) throw refuse(400, 'Saldo insuficiente.');
        await conn.query('UPDATE users SET `balance` = `balance` - ? WHERE `id` = ?', [total + fee, uid]);
      } else {
        if (owned < quantity) throw refuse(400, 'Cotas insuficientes.');
        await conn.query('UPDATE users SET `balance` = `balance` + ? WHERE `id` = ?', [total - fee, uid]);
      }

      const newQty = type === 'buy' ? owned + quantity : owned - quantity;
      if (newQty > 0) {
        await conn.query(
          'INSERT INTO portfolios (`user_id`, `sym`, `qty`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `qty` = ?',
          [uid, sym, newQty, newQty]
        );
      } else {
        await conn.query('DELETE FROM portfolios WHERE `user_id` = ? AND `sym` = ?', [uid, sym]);
      }

      const tx = {
        uid, uname: user.nick || user.name,
        type, sym, qty: quantity,
        price: stock.price, total, fee,
        fee_type: type === 'buy' ? 'buy_fee' : 'sell_fee',
        time: new Date().toLocaleTimeString('pt-BR'),
        ts:   Date.now()
      };
      await conn.query(
        `INSERT INTO transactions (\`uid\`, \`uname\`, \`type\`, \`sym\`, \`qty\`, \`price\`, \`total\`, \`fee\`, \`fee_type\`, \`time\`, \`ts\`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tx.uid, tx.uname, tx.type, tx.sym, tx.qty, tx.price, tx.total, tx.fee, tx.fee_type, tx.time, tx.ts]
      );

      // Repasse aos sócios da empresa. A lista de donos não é travada, porque Editar Ativo a apaga e
      // regrava, e a versão anterior do site não sabe esperar: se ela mudou no meio, a ordem é refeita.
      if (JSON.stringify(await ownersOf(conn)) !== JSON.stringify(owners)) throw changed('Os sócios da empresa mudaram agora. Tente de novo.');
      // Todos os sócios em dois pedidos ao banco: um por sócio deixaria a ordem lenta em empresa com muitos
      const paid = owners.map(o => ({ ...o, user: users[o.user_id], fee: Math.round(total * (o.pct / 100) * 100) / 100 }))
        .filter(o => o.user && o.fee >= 0.01);
      const totalPaid = paid.reduce((a, o) => a + o.fee, 0);
      if (paid.length) {
        await conn.query(
          `UPDATE users FORCE INDEX (PRIMARY) SET \`balance\` = ROUND(\`balance\` + CASE \`id\` ${paid.map(() => 'WHEN ? THEN ?').join(' ')} END, 2) WHERE \`id\` IN (?)`,
          [...paid.flatMap(o => [o.user_id, o.fee]), paid.map(o => o.user_id)]);
        await conn.query(
          'INSERT INTO dividends (`sym`, `stock_name`, `owner_id`, `owner_name`, `trader_name`, `type`, `trade_total`, `pct`, `fee`, `time`, `ts`) VALUES ?',
          [paid.map(o => [sym, stock.name, o.user_id, o.user.nick || o.user.name || '', tx.uname, type, total, o.pct, o.fee, tx.time, tx.ts])]);
      }

      const [col, count] = type === 'buy' ? ['demand', 'buys'] : ['supply', 'sells'];
      await conn.query(
        `UPDATE companies SET \`${col}\` = LEAST(0.95, \`${col}\` + 0.03), \`${count}\` = \`${count}\` + ?, \`volume\` = \`volume\` + ?,
           \`total_revenue\` = \`total_revenue\` + ? WHERE \`sym\` = ?`,
        [quantity, quantity, totalPaid, sym]
      );
      return { tx, fee, price: stock.price };
    }, ownersOf);

    const { tx, fee, price } = done;
    await logAdmin(`${tx.uname} ${type === 'buy' ? 'COMPROU' : 'VENDEU'} ${quantity}× ${sym} @ R$${price.toFixed(2)} | Taxa: R$${fee.toFixed(2)}`);

    const updatedUser = await usersStore.getUserById(uid);
    res.json({
      ok: true,
      tx,
      fee,
      feeType: tx.fee_type,
      user:  usersStore.safeUser(updatedUser),
      portfolio: await getPortfolio(uid)
    });
  } catch(e) {
    res.status(e.httpStatus || 500).json({ error: e.message });
  }
});

// GET /api/market/ranking
router.get('/ranking', async (req, res) => {
  try {
    const [stocks] = await pool.query('SELECT * FROM companies');
    const users  = await usersStore.getAllUsers();

    const reserved = await reservedMap(); // dinheiro em propostas de fatia: continua do jogador

    // Load all portfolios from MySQL in one query
    const [pfRows] = await pool.query('SELECT user_id, sym, qty FROM portfolios WHERE qty > 0');
    const pfMap = {};
    (pfRows || []).forEach(r => {
      if (!r?.sym) return;  // skip rows with null/empty symbol
      if (!pfMap[r.user_id]) pfMap[r.user_id] = {};
      pfMap[r.user_id][r.sym.toUpperCase()] = r.qty;
    });

    // Build stock lookup by sym for MV computation — MUST use uppercase keys
    const stockMap = {};
    (stocks || []).forEach(s => {
      if (s && s.sym) stockMap[s.sym.toUpperCase()] = s;
    });

    const investors = users
      .map(u => {
        const pf = pfMap[u.id] || {};
        let mv = 0;
        let orphanMv = 0;
        const orphans = [];
        Object.entries(pf).forEach(([sym, qty]) => {
          const s = stockMap[sym.toUpperCase()];
          if (s) {
            mv += s.price * qty;
          } else {
            // ORPHAN: portfolio holds a stock that no longer exists in companies
            orphanMv += qty;
            orphans.push({ sym, qty });
          }
        });
        const cash = u.balance + (reserved[u.id] || 0);
        const total = Math.round((cash + mv) * 100) / 100;
        return {
          id: u.id, name: u.nick || u.name,
          avatar: u.avatar, photo: hasAnyPhoto(u) ? photoUrlForUser(u) : null,
          role: normalizeRole(u.role), country: u.country,
          total, cash, stocks: mv,
          orphanMv, orphans: orphans.length > 0 ? orphans : undefined,
          wealthTier: computeTier(total),
          hasDonated: !!u.has_donated,
        };
      }).sort((a, b) => b.total - a.total);

    const supplyDemand = [...stocks].sort((a, b) =>
      (b.demand / (b.demand + b.supply)) - (a.demand / (a.demand + a.supply)));
    const topTraded = [...stocks].sort((a, b) => b.volume - a.volume);

    // Intraday movers — use day_open (current-day opening) as the reference.
    const dayPct = (s) => {
      const ref = s.day_open != null ? s.day_open : s.open;
      return ref > 0 ? (s.price - ref) / ref * 100 : 0;
    };
    const enrichedDay = stocks
      .filter(s => s.status === 'active')
      .map(s => ({ ...s, dayPct: dayPct(s) }));
    const topGainersDay = [...enrichedDay].sort((a, b) => b.dayPct - a.dayPct).slice(0, 5);
    const topLosersDay  = [...enrichedDay].sort((a, b) => a.dayPct - b.dayPct).slice(0, 5);

    res.json({
      investors,
      supplyDemand: supplyDemand.slice(0, 8),
      topTraded:    topTraded.slice(0, 8),
      topGainersDay,
      topLosersDay
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
