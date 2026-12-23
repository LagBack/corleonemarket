// ── Sócios: compra e venda de fatias entre jogadores ──────────────────────
// Regras:
//  - só jogador vende e só jogador compra; o site nunca é uma das partes;
//  - a fatia é "% da empresa": 100% são todos os donos somados (company_owners.pct
//    guarda a parte de cada um em % de cada trade, e a soma não muda numa venda);
//  - o dinheiro de uma proposta sai do saldo e fica reservado até a resposta, mas
//    continua contando no patrimônio para as taxas;
//  - o preço é livre: quem compra vê em quanto tempo a fatia se paga, e a Admin vê o que foge do comum;
//  - tudo o que mexe em dinheiro ou fatia roda numa transação só, junto com o registro.
// Ordem das travas, sempre a mesma: slice_state → company_owners → ofertas/propostas → users (por id).

const pool = require('./mysql');
const { logAdmin } = require('./admin-log');

const DAY = 86400000;
const MAX_PRICE = 1e12;
const MAX_OPEN_PROPOSALS = 20;
const MAX_BLOCKED_LOGS_PER_HOUR = 20;
const EPS = 1e-9;
const NEW_ACCOUNT_DAYS = 7;
const MAX_NEW_PER_HOUR = 40;
const PAUSED = 'As negociações de fatias estão pausadas. Você ainda pode cancelar ofertas e propostas.';

const round2 = n => Math.round(n * 100) / 100;
const brl = n => 'R$' + Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pctTxt = n => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '%';

/** Recusa por regra do jogo. `ctx` vai para o registro como tentativa bloqueada. */
class Refused extends Error {
  constructor(message, ctx = {}, status = 400) { super(message); this.refused = true; this.ctx = ctx; this.status = status; }
}

/** Disputa entre pedidos simultâneos: nada foi gravado e basta repetir. ER_CHECKREAD é do MariaDB 11.6 em diante; CHANGED é nosso. */
const isRetryable = e => ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_CHECKREAD', 'CHANGED'].includes(e.code);
const changed = message => Object.assign(new Error(message), { code: 'CHANGED' });
/** Quantas vezes tentar. Disputa se resolve em milissegundos; esperar trava parada custa até 50 s de uma das poucas conexões do site. */
const TRIES = { CHANGED: 30, ER_LOCK_WAIT_TIMEOUT: 2 };
const retryDelay = attempt => new Promise(r => setTimeout(r, 20 * Math.min(attempt, 6) + Math.random() * 40));

/**
 * Roda `fn` numa transação e repete em caso de disputa. Dentro dela, primeiro as travas, depois as
 * leituras comuns. O que `before` lê fora da transação, para saber o que travar, chega a `fn`.
 */
async function withTx(fn, before) {
  for (let attempt = 1; ; attempt++) {
    const known = before && await before(pool);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn, known);
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      if (!isRetryable(e) || attempt >= (TRIES[e.code] || 12)) throw e;
    } finally {
      conn.release();
    }
    await retryDelay(attempt);
  }
}

// ── Estado da aba ─────────────────────────────────────────────────────────
// team:   só a equipe vê, e negocia entre si. É assim que a aba chega ao site.
// open:   todos os jogadores.
// paused: todos veem, ninguém negocia. Cancelar e recusar continuam valendo, para dinheiro reservado nunca ficar preso.

const isTeam = u => !!u && ['moderator', 'admin', 'dev'].includes(String(u.role || '').trim().toLowerCase());
const brTime = (ts, opts) => new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', ...opts });
const hourTxt = ts => brTime(ts, { hour: '2-digit', minute: '2-digit' });
const dayTxt = ts => brTime(ts, { day: '2-digit', month: '2-digit' });

async function readState() {
  const [[s]] = await pool.query('SELECT * FROM slice_state WHERE `id` = 1');
  return s ? { mode: s.mode, lockedUntil: Number(s.locked_until) } : { mode: 'team', lockedUntil: 0 };
}

/** Só o estado, com 2 s de memória: vai em respostas que todos pedem o tempo inteiro. Na dúvida, escondida. */
let modeCache = { at: 0, mode: 'team' };
async function modeNow() {
  if (Date.now() - modeCache.at > 2000) {
    const mode = await readState().then(s => s.mode, () => 'team');
    modeCache = { at: Date.now(), mode };
  }
  return modeCache.mode;
}

/** Quando a conta passa a poder comprar; 0 se já pode. Conta nova começa com dinheiro, e uma compra o passaria para outra conta. */
function buyFrom(u) {
  const t = (Number(u && u.joined) || 0) + NEW_ACCOUNT_DAYS * DAY;
  return t > Date.now() && !isTeam(u) ? t : 0;
}

/** Fora da transação, antes de cada negócio: a aba está aberta para estes jogadores? */
async function checkAccess(ctx, ids, buyerId) {
  const s = await readState();
  if (s.mode === 'paused') throw new Refused(PAUSED, ctx, 409);
  if (Date.now() < s.lockedUntil) throw new Refused(`As negociações começam às ${hourTxt(s.lockedUntil)}.`, ctx, 409);
  const [people] = await pool.query('SELECT `id`, `role`, `joined` FROM users WHERE `id` IN (?)', [ids]);
  if (s.mode === 'team' && !people.every(isTeam)) throw new Refused('Por enquanto só a equipe negocia fatias, e só entre si.', ctx, 403);
  const from = buyFrom(people.find(p => p.id === buyerId));
  if (from) throw new Refused(`Contas com menos de ${NEW_ACCOUNT_DAYS} dias ainda não compram fatias. A sua libera em ${dayTxt(from)}, às ${hourTxt(from)}.`, ctx, 403);
}

/** Primeira trava de todo negócio: quem pausa espera os que já começaram e barra os que vêm depois. */
async function lockOpen(conn, ctx) {
  const [[s]] = await conn.query('SELECT `mode` FROM slice_state WHERE `id` = 1 LOCK IN SHARE MODE');
  if (!s || s.mode === 'paused') throw new Refused(PAUSED, ctx, 409);
}

/** Botões da Admin: abrir para todos, pausar e, com a aba fechada, devolver tudo o que está em aberto. */
async function changeState(adminId, action) {
  if (!['open', 'pause', 'refund'].includes(action)) throw new Refused('Pedido inválido.');
  const out = await withTx(async conn => {
    const [[s]] = await conn.query('SELECT * FROM slice_state WHERE `id` = 1 FOR UPDATE');
    if (!s) throw new Refused('A aba ainda está sendo instalada. Tente de novo em um minuto.', {}, 409);
    if (action === 'open' && s.mode === 'open') throw new Refused('A aba já está aberta para todos.', {}, 409);
    if (action === 'open' && Date.now() < Number(s.locked_until)) {
      throw new Refused(`Espere até as ${hourTxt(Number(s.locked_until))}: a versão antiga do site ainda pode estar desligando.`, {}, 409);
    }
    if (action === 'pause' && s.mode !== 'open') throw new Refused('A aba não está aberta para os jogadores.', {}, 409);
    if (action === 'refund' && s.mode === 'open') throw new Refused('Pause as negociações antes de devolver as propostas.', {}, 409);

    let note = 'abriu a aba Sócios para todos os jogadores.', lines = [];
    if (action === 'refund') {
      const [offers] = await conn.query('SELECT `id` FROM slice_offers WHERE `status` = "open" FOR UPDATE');
      const [props] = await conn.query('SELECT `price`, `buyer_id` FROM slice_proposals WHERE `status` = "open" FOR UPDATE');
      if (!offers.length && !props.length) throw new Refused('Não há oferta nem proposta aberta.', {}, 409);
      await lockUsers(conn, props.map(p => p.buyer_id)); // todos de uma vez, na mesma ordem dos outros negócios
      await cancelOffersOf(conn, '1 = 1', [], 'A Admin tirou todas as ofertas do ar.');
      await refundProposalsOf(conn, '1 = 1', [], 'A Admin encerrou todas as propostas.');
      note = [offers.length && `tirou ${offers.length} ${offers.length === 1 ? 'oferta' : 'ofertas'} do ar`,
        props.length && `devolveu ${props.length} ${props.length === 1 ? 'proposta' : 'propostas'}`].filter(Boolean).join(' e ') + '.';
      lines = [['Reservado por todos os jogadores', brl(props.reduce((a, p) => a + p.price, 0)), brl(0)]];
    } else {
      if (action === 'pause') note = 'pausou as negociações de fatias.';
      await conn.query('UPDATE slice_state SET `mode` = ?, `updated_at` = ?, `updated_by` = ? WHERE `id` = 1', [action === 'open' ? 'open' : 'paused', Date.now(), adminId]);
    }
    const [[u]] = await conn.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [adminId]);
    await writeLog(conn, { kind: 'admin_mode', buyerId: adminId, buyerName: nameOf(u), note: `${nameOf(u)} ${note}`, lines });
    return note;
  });
  modeCache.at = 0;
  await logAdmin(`🤝 Sócios: a Admin ${out}`);
  return { ok: true };
}

// ── Leitura e travas ──────────────────────────────────────────────────────

/** Só letras sem acento e números: para o banco "CRLNÉ4" é igual a "CRLNE4", e a fatia ficaria gravada com o código errado. */
const cleanSym = s => { const t = String(s || '').trim().toUpperCase(); return /^[A-Z0-9]{1,10}$/.test(t) ? t : ''; };
const nameOf = u => (u && (u.nick || u.name)) || 'Conta apagada';

function parseShare(v) {
  const n = Number(v);
  return typeof v !== 'boolean' && v !== '' && v !== null && Number.isFinite(n) ? round2(n) : NaN;
}
const parsePrice = parseShare;

function checkNumbers(share, price, ctx) {
  if (!(share >= 0.01 && share <= 100)) throw new Refused('A fatia precisa ficar entre 0,01% e 100%.', ctx);
  if (!(price >= 0.01 && price <= MAX_PRICE)) throw new Refused('Preço inválido. Use um valor entre R$0,01 e R$1 trilhão.', ctx);
}

/** Fora da transação: empresa apagada depois disto fica sem donos, e a trava dos donos barra o negócio. */
async function getCompany(sym) {
  const [rows] = await pool.query('SELECT `sym`, `name`, `status` FROM companies WHERE `sym` = ?', [sym]);
  if (!rows.length || rows[0].status === 'deleted') throw new Refused('Empresa não encontrada.', {}, 404);
  return rows[0];
}

/**
 * Trava os donos da empresa. É o que põe em fila tudo o que mexe nas fatias dela. FORCE INDEX, aqui e nas
 * outras travas: em tabela pequena o banco prefere varrer tudo, e trancaria também as outras empresas.
 */
async function lockOwners(conn, sym) {
  const [rows] = await conn.query('SELECT `user_id`, `pct` FROM company_owners FORCE INDEX (uk_sym_user) WHERE `sym` = ? ORDER BY `user_id` FOR UPDATE', [sym]);
  const total = rows.reduce((a, r) => a + r.pct, 0);
  const pct = id => (rows.find(r => r.user_id === id) || { pct: 0 }).pct;
  return { rows, total, pct, share: id => (total > 0 ? round2(pct(id) / total * 100) : 0) };
}

/** Trava os jogadores de uma vez, sempre na ordem do id. FORCE INDEX: sem ele, o banco pode varrer e travar a tabela inteira. */
async function lockUsers(conn, ids) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return {};
  const [rows] = await conn.query(
    'SELECT `id`, `nick`, `name`, `balance` FROM users FORCE INDEX (PRIMARY) WHERE `id` IN (?) ORDER BY `id` FOR UPDATE', [uniq]);
  return Object.fromEntries(rows.map(u => [u.id, u]));
}

/** Com trava: a leitura comum pode devolver o saldo de quando a transação começou. */
async function balanceOf(conn, id) {
  const [rows] = await conn.query('SELECT `balance` FROM users WHERE `id` = ? FOR UPDATE', [id]);
  return rows.length ? round2(rows[0].balance) : null;
}

const addBalance = (conn, id, delta) =>
  conn.query('UPDATE users SET `balance` = ROUND(`balance` + ?, 2) WHERE `id` = ?', [delta, id]);

/** Quanto da fatia já está à venda por este jogador nesta empresa. */
async function listedShare(conn, sym, uid) {
  const [rows] = await conn.query(
    'SELECT `share` FROM slice_offers FORCE INDEX (idx_seller) WHERE `sym` = ? AND `seller_id` = ? AND `status` = "open" FOR UPDATE', [sym, uid]);
  return round2(rows.reduce((a, r) => a + r.share, 0));
}

/** Contra robô: fazer e cancelar sem parar encheria os avisos de quem recebe e o registro da Admin. Depois das travas, para a conta ser exata. */
async function checkRhythm(conn, table, column, uid, ctx) {
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE \`${column}\` = ? AND \`created_at\` > ?`, [uid, Date.now() - 3600000]);
  if (n >= MAX_NEW_PER_HOUR) throw new Refused('Foram muitas em pouco tempo. Tente de novo mais tarde.', ctx, 429);
}

/** Passa `share`% da empresa de um jogador para outro. A soma dos donos não muda. */
async function moveSlice(conn, sym, owners, sellerId, buyerId, share) {
  const have = owners.pct(sellerId);
  const left = have / owners.total * 100 - share;
  const all = left < 0.005;                            // vendeu tudo: some da lista, sem resto de centavos
  const delta = all ? have : owners.total * share / 100;
  if (all) await conn.query('DELETE FROM company_owners WHERE `sym` = ? AND `user_id` = ?', [sym, sellerId]);
  else await conn.query('UPDATE company_owners SET `pct` = `pct` - ? WHERE `sym` = ? AND `user_id` = ?', [delta, sym, sellerId]);
  await conn.query(
    'INSERT INTO company_owners (`sym`, `user_id`, `pct`, `created_at`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `pct` = `pct` + VALUES(`pct`)',
    [sym, buyerId, delta, Date.now()]);
}

/**
 * Repasses dos últimos 7 dias, por empresa (ou de um jogador só): { SYM: { total, pace, peak } }.
 * `pace` é o que rende num dia comum: a média sem o melhor dia. Uma única ordem gigante
 * faria qualquer fatia parecer que se paga em um dia. `peak` avisa quando metade ou mais
 * da semana veio de um dia só: { part: %, day: 'dd/mm' }.
 */
async function weekRevenue(conn, ownerId) {
  const [rows] = await conn.query(
    'SELECT `sym`, FLOOR((`ts` - 10800000) / 86400000) AS d, SUM(`fee`) AS total FROM dividends WHERE `ts` >= ?'
      + (ownerId ? ' AND `owner_id` = ?' : '') + ' GROUP BY `sym`, d', // dia pelo horário de Brasília
    ownerId ? [Date.now() - 7 * DAY, ownerId] : [Date.now() - 7 * DAY]);
  const out = {};
  for (const r of rows) {
    const c = out[r.sym.toUpperCase()] ||= { total: 0, best: 0 }, v = Number(r.total) || 0;
    c.total += v;
    if (v > c.best) { c.best = v; c.bestDay = Number(r.d); }
  }
  for (const c of Object.values(out)) {
    const part = Math.round(c.best / c.total * 100);
    c.peak = part >= 50 ? { part, day: dayTxt((c.bestDay + 0.5) * DAY + 10800000) } : null;
    c.pace = round2((c.total - c.best) / 6);
    c.total = round2(c.total);
  }
  return out;
}

// ── Registro ──────────────────────────────────────────────────────────────

async function writeLog(conn, e) {
  const [r] = await conn.query(
    `INSERT INTO slice_log (\`ts\`, \`kind\`, \`status\`, \`sym\`, \`share\`, \`price\`, \`seller_id\`, \`seller_name\`,
       \`buyer_id\`, \`buyer_name\`, \`ref\`, \`note\`, \`detail\`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [Date.now(), e.kind, e.status || 'ok', e.sym || null, e.share ?? null, e.price ?? null,
      e.sellerId || null, e.sellerName || null, e.buyerId || null, e.buyerName || null, e.ref || null,
      String(e.note || '').slice(0, 500), JSON.stringify({ lines: e.lines || [], checks: e.checks || [] })]);
  return r.insertId;
}

/** Tentativa recusada. Fica fora da transação (que foi desfeita) e tem limite por hora. */
async function writeBlocked(uid, err) {
  try {
    const [[{ n }]] = await pool.query(
      'SELECT COUNT(*) AS n FROM slice_log WHERE `kind` = "blocked" AND `buyer_id` = ? AND `ts` > ?', [uid, Date.now() - 3600000]);
    if (n >= MAX_BLOCKED_LOGS_PER_HOUR) return;
    const [[u]] = await pool.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [uid]);
    const c = err.ctx || {};
    const num = v => (Number.isFinite(v) && Math.abs(v) <= 1e15 ? v : null);
    await writeLog(pool, {
      kind: 'blocked', status: 'blocked', sym: c.sym || null, share: num(c.share), price: num(c.price),
      buyerId: uid, buyerName: nameOf(u), ref: c.ref, note: `${c.action || 'Tentativa'}: ${err.message} Nada mudou.`,
      checks: [['Nenhum saldo ou fatia alterado', true]],
    });
  } catch (e) { console.error('❌ Falha ao registrar tentativa bloqueada:', e.message); }
}

async function notify(conn, to, from, type, message) {
  await conn.query(
    'INSERT INTO notifications (`recipient_user_id`, `actor_user_id`, `type`, `reference_type`, `reference_id`, `message`, `is_read`, `created_at`) VALUES (?, ?, ?, "socios", NULL, ?, 0, ?)',
    [to, from, type, message.slice(0, 500), Date.now()]);
}

/** Motivos para a Admin olhar uma venda que, nas contas, está certa. */
async function reviewReasons(conn, { sym, share, price, sellerId, buyerId }) {
  const reasons = [];
  const perDay = ((await weekRevenue(conn))[sym]?.pace || 0) * share / 100;
  if (price >= 100000 && price > perDay * 1000) reasons.push('preço muito acima do que a fatia rende');
  if (perDay >= 1000 && price < perDay) reasons.push('preço muito abaixo do que a fatia rende');
  // conta criada só para passar o dinheiro inicial adiante nunca comprou nem vendeu ações
  if (price >= 10000) {
    const [traded] = await conn.query('SELECT 1 FROM transactions WHERE `uid` = ? LIMIT 1', [buyerId]);
    if (!traded.length) reasons.push('o comprador nunca negociou ações');
  }
  // O preço é livre: o que foge do comum não é barrado, só fica marcado para a Admin olhar
  const [pair] = await conn.query(
    `SELECT \`seller_id\`, \`ts\` FROM slice_log WHERE \`kind\` = 'sale' AND \`ts\` > ?
       AND ((\`seller_id\` = ? AND \`buyer_id\` = ?) OR (\`seller_id\` = ? AND \`buyer_id\` = ?))`,
    [Date.now() - 3 * DAY, sellerId, buyerId, buyerId, sellerId]);
  if (price >= 100000 && pair.some(r => r.seller_id === buyerId)) reasons.push('dinheiro indo e voltando entre estes dois jogadores em menos de 3 dias');
  const today = pair.filter(r => Number(r.ts) > Date.now() - DAY).length;
  if (today >= 2) reasons.push(`${today + 1} vendas entre os mesmos jogadores em 24 horas`);
  return reasons;
}

/**
 * Conclui uma venda entre dois jogadores já travados. `reserved` = o dinheiro do
 * comprador já saiu do saldo quando ele fez a proposta.
 */
async function settle(conn, { sym, company, owners, users, sellerId, buyerId, share, price, ref, reserved, note }) {
  const seller = users[sellerId], buyer = users[buyerId];
  const before = { s: round2(seller.balance), b: round2(buyer.balance), ss: owners.share(sellerId), bs: owners.share(buyerId), total: owners.total };

  if (!reserved) await addBalance(conn, buyerId, -price);
  await addBalance(conn, sellerId, price);
  await moveSlice(conn, sym, owners, sellerId, buyerId, share);

  // Relê do banco e confere. Se algo não bater, o erro desfaz tudo.
  const now = await lockOwners(conn, sym);
  const after = { s: await balanceOf(conn, sellerId), b: await balanceOf(conn, buyerId), ss: now.share(sellerId), bs: now.share(buyerId), total: now.total };
  const [[{ n: soldBefore }]] = await conn.query('SELECT COUNT(*) AS n FROM slice_log WHERE `kind` = "sale" AND `ref` = ?', [ref]);
  const paid = round2(before.b - after.b + (reserved ? price : 0));
  const received = round2(after.s - before.s);
  const checks = [
    ['Valor pago é igual ao recebido', Math.abs(paid - received) < 0.011 && Math.abs(received - price) < 0.011],
    ['Fatias da empresa continuam somando 100%', Math.abs(after.total - before.total) < EPS * Math.max(1, before.total)],
    ['Vendida uma única vez', soldBefore === 0],
    // quem já estava devendo pode vender, ou ter aceita uma proposta já paga
    ['Ninguém ficou devendo', after.s >= Math.min(0, before.s) && after.b >= Math.min(0, before.b)],
  ];
  const failed = checks.filter(c => !c[1]);
  if (failed.length) throw new Error(`Conferência da venda falhou: ${failed.map(c => c[0]).join('; ')}`);

  const reasons = await reviewReasons(conn, { sym, share, price, sellerId, buyerId });
  await writeLog(conn, {
    kind: 'sale', status: reasons.length ? 'review' : 'ok', sym, share, price, ref,
    sellerId, sellerName: nameOf(seller), buyerId, buyerName: nameOf(buyer),
    note: note + (reasons.length ? ` Para revisar: ${reasons.join('; ')}.` : ''),
    lines: [
      [`Saldo de ${nameOf(seller)}`, brl(before.s), brl(after.s)],
      reserved ? [`Reservado de ${nameOf(buyer)}`, brl(price), brl(0)] : [`Saldo de ${nameOf(buyer)}`, brl(before.b), brl(after.b)],
      [`Fatia de ${nameOf(seller)}`, pctTxt(before.ss), pctTxt(after.ss)],
      [`Fatia de ${nameOf(buyer)}`, pctTxt(before.bs), pctTxt(after.bs)],
    ],
    checks,
  });
  return { sym, share, price, sellerLeft: after.ss, sellerName: nameOf(seller), buyerName: nameOf(buyer), companyName: company.name, balance: after.b };
}

// ── Ofertas de venda ──────────────────────────────────────────────────────

async function createOffer(uid, body) {
  const sym = cleanSym(body.sym), share = parseShare(body.share), price = parsePrice(body.price);
  const ctx = { action: 'Pôr à venda', sym, share, price };
  checkNumbers(share, price, ctx);
  await checkAccess(ctx, [uid]);
  const company = await getCompany(sym);
  return withTx(async conn => {
    await lockOpen(conn, ctx);
    const owners = await lockOwners(conn, sym);
    const have = owners.share(uid);
    if (have <= 0) throw new Refused('Você não tem fatia dessa empresa.', ctx, 403);
    if (await listedShare(conn, sym, uid) > 0) throw new Refused('Você já tem uma oferta aberta dessa empresa. Cancele antes de fazer outra.', ctx);
    if (share > have + EPS) throw new Refused(`Você só tem ${pctTxt(have)} dessa empresa.`, ctx);
    await checkRhythm(conn, 'slice_offers', 'seller_id', uid, ctx);
    const [r] = await conn.query(
      'INSERT INTO slice_offers (`sym`, `seller_id`, `share`, `price`, `status`, `created_at`) VALUES (?, ?, ?, ?, "open", ?)',
      [sym, uid, share, price, Date.now()]);
    const [[u]] = await conn.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [uid]);
    if (!u) throw new Refused('Jogador não encontrado.', {}, 404); // conta apagada com a sessão ainda aberta
    await writeLog(conn, {
      kind: 'offer', sym, share, price, ref: 'O' + r.insertId, sellerId: uid, sellerName: nameOf(u),
      note: `${nameOf(u)} pôs ${pctTxt(share)} da ${company.name} à venda. Nenhum dinheiro se moveu.`,
      lines: [[`À venda por ${nameOf(u)}`, pctTxt(0), pctTxt(share)]],
      checks: [['Vendedor tem a fatia livre', true], ['Preço válido', true]],
    });
    return { id: r.insertId };
  });
}

async function cancelOffer(uid, id) {
  return withTx(async conn => {
    const [[o]] = await conn.query('SELECT * FROM slice_offers WHERE `id` = ? FOR UPDATE', [id]);
    if (!o || o.status !== 'open') throw new Refused('Essa oferta já foi encerrada.', {}, 404);
    if (o.seller_id !== uid) throw new Refused('Só quem pôs à venda pode cancelar.', { action: 'Cancelar oferta', sym: o.sym, ref: 'O' + id }, 403);
    await closeOffer(conn, o, 'cancelled', 'Cancelada por quem pôs à venda. Nenhum dinheiro se moveu.');
    return { ok: true };
  });
}

async function closeOffer(conn, o, status, note) {
  await conn.query('UPDATE slice_offers SET `status` = ?, `closed_at` = ? WHERE `id` = ?', [status, Date.now(), o.id]);
  const [[u]] = await conn.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [o.seller_id]);
  await writeLog(conn, {
    kind: 'offer_cancelled', sym: o.sym, share: o.share, price: o.price, ref: 'O' + o.id, sellerId: o.seller_id, sellerName: nameOf(u),
    note, lines: [[`À venda por ${nameOf(u)}`, pctTxt(o.share), pctTxt(0)]],
  });
}

async function buyOffer(uid, id) {
  const [[peek]] = await pool.query('SELECT * FROM slice_offers WHERE `id` = ?', [id]);
  if (!peek) throw new Refused('Oferta não encontrada.', {}, 404);
  const { sym, seller_id: sellerId, share, price } = peek;
  const ctx = { action: 'Comprar fatia', sym, share, price, ref: 'O' + id };
  if (sellerId === uid) throw new Refused('Você não pode comprar a sua própria oferta.', ctx);

  await checkAccess(ctx, [uid, sellerId], uid);
  const company = await getCompany(sym);
  const sale = await withTx(async conn => {
    await lockOpen(conn, ctx);
    const owners = await lockOwners(conn, sym);
    const [[o]] = await conn.query('SELECT `status` FROM slice_offers WHERE `id` = ? FOR UPDATE', [id]);
    if (o.status !== 'open') throw new Refused('Essa fatia já foi vendida ou retirada.', ctx, 409);
    if (owners.share(sellerId) + EPS < share) throw new Refused('O vendedor não tem mais essa fatia.', ctx, 409);
    const users = await lockUsers(conn, [uid, sellerId]);
    if (!users[uid] || !users[sellerId]) throw new Refused('Jogador não encontrado.', ctx, 404);
    if (users[uid].balance < price) throw new Refused('Saldo insuficiente.', ctx);
    const out = await settle(conn, { sym, company, owners, users, sellerId, buyerId: uid, share, price, ref: 'O' + id,
      note: `${nameOf(users[uid])} comprou a oferta de ${nameOf(users[sellerId])}.` });
    await conn.query('UPDATE slice_offers SET `status` = "sold", `buyer_id` = ?, `closed_at` = ? WHERE `id` = ?', [uid, Date.now(), id]);
    await notify(conn, sellerId, uid, 'SLICE_SOLD', `${out.buyerName} comprou ${pctTxt(share)} da ${company.name} por ${brl(price)}.`);
    return out;
  });
  await afterSale(sale, sellerId);
  return sale;
}

/** Depois da venda: aviso no log geral e devolução de propostas que ficaram sem alvo. */
async function afterSale(s, sellerId) {
  await logAdmin(`🤝 ${s.buyerName} comprou ${pctTxt(s.share)} da ${s.sym} de ${s.sellerName} por ${brl(s.price)}`);
  if (s.sellerLeft > 0) return;
  const [rows] = await pool.query('SELECT `id` FROM slice_proposals WHERE `sym` = ? AND `seller_id` = ? AND `status` = "open"', [s.sym, sellerId]);
  for (const p of rows) {
    await withTx(conn => refundProposal(conn, p.id, 'cancelled', `${s.sellerName} não tem mais fatia da empresa.`)).catch(e =>
      console.error('Devolução de proposta:', e.message));
  }
}

// ── Propostas de compra ───────────────────────────────────────────────────

async function createProposal(uid, body) {
  const sym = cleanSym(body.sym), share = parseShare(body.share), price = parsePrice(body.price);
  const sellerId = String(body.sellerId || '').slice(0, 36);
  const ctx = { action: 'Fazer proposta', sym, share, price };
  checkNumbers(share, price, ctx);
  if (sellerId === uid) throw new Refused('Você não pode fazer proposta para você mesmo.', ctx);
  await checkAccess(ctx, [uid, sellerId], uid);
  const company = await getCompany(sym);
  return withTx(async conn => {
    await lockOpen(conn, ctx);
    const owners = await lockOwners(conn, sym);
    const have = owners.share(sellerId);
    if (have <= 0) throw new Refused('Esse jogador não é sócio dessa empresa.', ctx);
    if (share > have + EPS) throw new Refused(`Esse sócio só tem ${pctTxt(have)} da empresa.`, ctx);
    const [open] = await conn.query('SELECT `sym`, `seller_id` FROM slice_proposals FORCE INDEX (idx_buyer) WHERE `buyer_id` = ? AND `status` = "open" FOR UPDATE', [uid]);
    if (open.length >= MAX_OPEN_PROPOSALS) throw new Refused(`Você já tem ${MAX_OPEN_PROPOSALS} propostas abertas.`, ctx);
    if (open.some(p => p.sym === sym && p.seller_id === sellerId)) throw new Refused('Você já tem uma proposta aberta para esse sócio nessa empresa.', ctx);
    const users = await lockUsers(conn, [uid]);
    if (!users[uid]) throw new Refused('Jogador não encontrado.', ctx, 404);
    if (users[uid].balance < price) throw new Refused('Saldo insuficiente para reservar esse valor.', ctx);
    const [[seller]] = await conn.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [sellerId]);
    if (!seller) throw new Refused('Esse sócio não tem mais conta no jogo.', ctx, 404);
    await checkRhythm(conn, 'slice_proposals', 'buyer_id', uid, ctx);

    await addBalance(conn, uid, -price);
    const [r] = await conn.query(
      'INSERT INTO slice_proposals (`sym`, `buyer_id`, `seller_id`, `share`, `price`, `status`, `created_at`) VALUES (?, ?, ?, ?, ?, "open", ?)',
      [sym, uid, sellerId, share, price, Date.now()]);
    const before = round2(users[uid].balance), after = await balanceOf(conn, uid);
    const who = nameOf(users[uid]);
    await writeLog(conn, {
      kind: 'proposal', sym, share, price, ref: 'P' + r.insertId, sellerId, sellerName: nameOf(seller), buyerId: uid, buyerName: who,
      note: 'O valor saiu do saldo e está reservado até a resposta. Continua contando para as taxas.',
      lines: [[`Saldo livre de ${who}`, brl(before), brl(after)], ['Reservado nesta proposta', brl(0), brl(price)]],
      checks: [['Saldo mais reserva não mudou', Math.abs(before - after - price) < 0.011]],
    });
    await notify(conn, sellerId, uid, 'SLICE_PROPOSAL', `${who} oferece ${brl(price)} por ${pctTxt(share)} da ${company.name}.`);
    return { id: r.insertId, balance: after };
  });
}

/** Devolve o dinheiro de uma proposta aberta. Retorna null se ela já foi encerrada. */
async function refundProposal(conn, id, status, reason, actorId) {
  const [[p]] = await conn.query('SELECT * FROM slice_proposals WHERE `id` = ? FOR UPDATE', [id]);
  if (!p || p.status !== 'open') return null;
  const users = await lockUsers(conn, [p.buyer_id]);
  const buyer = users[p.buyer_id];
  await conn.query('UPDATE slice_proposals SET `status` = ?, `closed_at` = ? WHERE `id` = ?', [status, Date.now(), id]);
  if (!buyer) return p;
  await addBalance(conn, p.buyer_id, p.price);
  const before = round2(buyer.balance), after = await balanceOf(conn, p.buyer_id);
  const [[seller]] = await conn.query('SELECT `nick`, `name` FROM users WHERE `id` = ?', [p.seller_id]);
  await writeLog(conn, {
    kind: status === 'refused' ? 'proposal_refused' : 'proposal_cancelled', sym: p.sym, share: p.share, price: p.price, ref: 'P' + id,
    sellerId: p.seller_id, sellerName: nameOf(seller), buyerId: p.buyer_id, buyerName: nameOf(buyer),
    note: `${reason} A reserva voltou inteira.`,
    lines: [[`Saldo livre de ${nameOf(buyer)}`, brl(before), brl(after)], ['Reservado nesta proposta', brl(p.price), brl(0)]],
    checks: [['Reserva devolvida por inteiro', Math.abs(after - before - p.price) < 0.011]],
  });
  if (actorId !== p.buyer_id) {
    await notify(conn, p.buyer_id, p.seller_id, 'SLICE_REFUNDED', `Sua proposta por ${pctTxt(p.share)} da ${p.sym} foi encerrada: ${reason} ${brl(p.price)} voltou para o seu saldo.`);
  }
  return p;
}

async function closeProposal(uid, id, action) {
  const [[p]] = await pool.query('SELECT * FROM slice_proposals WHERE `id` = ?', [id]);
  if (!p) throw new Refused('Proposta não encontrada.', {}, 404);
  const ctx = { action: action === 'refuse' ? 'Recusar proposta' : 'Cancelar proposta', sym: p.sym, share: p.share, price: p.price, ref: 'P' + id };
  if (action === 'refuse' && p.seller_id !== uid) throw new Refused('Só quem recebeu a proposta pode recusar.', ctx, 403);
  if (action === 'cancel' && p.buyer_id !== uid) throw new Refused('Só quem fez a proposta pode cancelar.', ctx, 403);
  const done = await withTx(conn => refundProposal(conn, id,
    action === 'refuse' ? 'refused' : 'cancelled', action === 'refuse' ? 'O sócio recusou.' : 'Cancelada por quem fez.', uid));
  if (!done) throw new Refused('Essa proposta já foi encerrada.', {}, 409);
  return { ok: true };
}

async function acceptProposal(uid, id) {
  const [[peek]] = await pool.query('SELECT * FROM slice_proposals WHERE `id` = ?', [id]);
  if (!peek) throw new Refused('Proposta não encontrada.', {}, 404);
  const { sym, buyer_id: buyerId, seller_id: sellerId, share, price } = peek;
  const ctx = { action: 'Aceitar proposta', sym, share, price, ref: 'P' + id };
  if (sellerId !== uid) throw new Refused('Só quem recebeu a proposta pode aceitar.', ctx, 403);

  await checkAccess(ctx, [uid, buyerId]);
  const company = await getCompany(sym);
  const sale = await withTx(async conn => {
    await lockOpen(conn, ctx);
    const owners = await lockOwners(conn, sym);
    const listed = await listedShare(conn, sym, uid);
    const [[p]] = await conn.query('SELECT `status` FROM slice_proposals WHERE `id` = ? FOR UPDATE', [id]);
    if (p.status !== 'open') throw new Refused('Essa proposta já foi encerrada.', ctx, 409);
    const have = owners.share(uid);
    if (have + EPS < share) throw new Refused(`Você só tem ${pctTxt(have)} dessa empresa.`, ctx, 409);
    if (round2(have - listed) + EPS < share) throw new Refused(`Você pôs ${pctTxt(listed)} à venda. Cancele a oferta antes de aceitar.`, ctx, 409);
    const users = await lockUsers(conn, [uid, buyerId]);
    if (!users[uid] || !users[buyerId]) throw new Refused('Jogador não encontrado.', ctx, 404);
    const out = await settle(conn, { sym, company, owners, users, sellerId: uid, buyerId, share, price, ref: 'P' + id, reserved: true,
      note: `${nameOf(users[uid])} aceitou a proposta de ${nameOf(users[buyerId])}.` });
    await conn.query('UPDATE slice_proposals SET `status` = "accepted", `closed_at` = ? WHERE `id` = ?', [Date.now(), id]);
    await notify(conn, buyerId, uid, 'SLICE_ACCEPTED', `${out.sellerName} aceitou sua proposta. ${pctTxt(share)} da ${company.name} agora é sua.`);
    return out;
  });
  await afterSale(sale, uid);
  return { ...sale, balance: undefined };
}

// ── Reserva e patrimônio ──────────────────────────────────────────────────

/** { idDoJogador: dinheiro reservado em propostas abertas } */
async function reservedMap() {
  const [rows] = await pool.query('SELECT `buyer_id`, SUM(`price`) AS total FROM slice_proposals WHERE `status` = "open" GROUP BY `buyer_id`');
  return Object.fromEntries(rows.map(r => [r.buyer_id, round2(Number(r.total) || 0)]));
}

async function reservedOf(uid) {
  const [[r]] = await pool.query('SELECT COALESCE(SUM(`price`), 0) AS total FROM slice_proposals WHERE `buyer_id` = ? AND `status` = "open"', [uid]);
  return round2(Number(r.total) || 0);
}

/**
 * Saldo livre + reservado, lidos no mesmo instante. Em duas consultas, uma proposta feita
 * entre elas contaria o dinheiro duas vezes (ou nenhuma) na hora da taxa.
 */
async function cashOf(uid) {
  const [[r]] = await pool.query(
    `SELECT (SELECT \`balance\` FROM users WHERE \`id\` = ?) AS balance,
            (SELECT SUM(\`price\`) FROM slice_proposals WHERE \`buyer_id\` = ? AND \`status\` = 'open') AS reserved`, [uid, uid]);
  return (Number(r.balance) || 0) + round2(Number(r.reserved) || 0);
}

/**
 * Cobrança de taxa com saldo insuficiente: devolve propostas (a mais nova primeiro)
 * até cobrir. Roda dentro da transação da cobrança, antes de ela ler o saldo.
 */
async function releaseForFee(conn, uid, due) {
  const [open] = await conn.query('SELECT `id` FROM slice_proposals FORCE INDEX (idx_buyer) WHERE `buyer_id` = ? AND `status` = "open" ORDER BY `id` DESC FOR UPDATE', [uid]);
  for (const p of open) {
    const users = await lockUsers(conn, [uid]);
    if (!users[uid] || users[uid].balance >= due) return;
    await refundProposal(conn, p.id, 'cancelled', 'O saldo livre não cobria a taxa do jogo.');
  }
}

// ── Mudanças feitas pela Admin ────────────────────────────────────────────

const sameOwners = (a, b) => {
  const key = list => list.map(o => `${o.userId}:${Number(o.pct).toFixed(6)}`).sort().join('|');
  return key(a) === key(b);
};

async function cancelOffersOf(conn, where, params, note) {
  const [rows] = await conn.query(`SELECT * FROM slice_offers WHERE \`status\` = 'open' AND ${where} FOR UPDATE`, params);
  for (const o of rows) await closeOffer(conn, o, 'cancelled', note);
}

async function refundProposalsOf(conn, where, params, reason) {
  const [rows] = await conn.query(`SELECT \`id\` FROM slice_proposals WHERE \`status\` = 'open' AND ${where}`, params);
  for (const p of rows) await refundProposal(conn, p.id, 'cancelled', reason);
}

/**
 * Donos definidos em Admin → Editar Ativo. `base` são os donos que a tela mostrava:
 * se uma venda aconteceu depois disso, recusa, para não desfazer a venda sem querer.
 */
async function setOwnersByAdmin(sym, owners, base, adminId) {
  return withTx(async conn => {
    const cur = await lockOwners(conn, sym);
    const current = cur.rows.map(r => ({ userId: r.user_id, pct: r.pct }));
    const [people] = await conn.query('SELECT `id`, `nick`, `name` FROM users WHERE `id` IN (?)', [[...current, ...owners].map(o => o.userId).concat(adminId, '')]);
    const nm = id => nameOf(people.find(p => p.id === id));
    // a tela não mostra sócio de conta apagada: sem este filtro, a empresa dele nunca mais poderia ser editada
    const shown = current.filter(o => people.some(p => p.id === o.userId));
    if (sameOwners(shown, owners)) return false;
    if (!Array.isArray(base) || !sameOwners(shown, base)) {
      throw new Error('Os sócios desta empresa mudaram depois que você abriu esta tela. Escolha a empresa de novo e refaça a alteração.');
    }
    await cancelOffersOf(conn, '`sym` = ?', [sym], 'A Admin mudou os sócios da empresa.');
    await conn.query('DELETE FROM company_owners WHERE `sym` = ?', [sym]);
    for (const o of owners) {
      await conn.query('INSERT INTO company_owners (`sym`, `user_id`, `pct`, `created_at`) VALUES (?, ?, ?, ?)', [sym, o.userId, o.pct, Date.now()]);
    }
    await setFounderIfMissing(conn, sym);
    await refundProposalsOf(conn, '`sym` = ? AND `seller_id` NOT IN (?)', [sym, owners.map(o => o.userId).concat('')], 'A Admin mudou os sócios e esse jogador não tem mais fatia da empresa.');
    const show = (list, id) => { const t = list.reduce((a, o) => a + Number(o.pct), 0), x = list.find(o => o.userId === id); return pctTxt(x ? Number(x.pct) / t * 100 : 0); };
    await writeLog(conn, {
      kind: 'admin_owners', status: 'review', sym, buyerId: adminId, buyerName: nm(adminId),
      note: `${nm(adminId)} mudou os sócios em Editar Ativo. Não foi venda entre jogadores.`,
      lines: [...new Set([...current, ...owners].map(o => o.userId))].map(id => [`Fatia de ${nm(id)}`, show(current, id), show(owners, id)]),
    });
    return true;
  });
}

/** Fundador = maior dono na criação. Só muda de "vazio" para alguém, nunca depois. */
async function setFounderIfMissing(conn, sym) {
  await conn.query(
    `UPDATE companies SET \`founder_id\` = (SELECT \`user_id\` FROM company_owners WHERE \`sym\` = ? ORDER BY \`pct\` DESC, \`id\` ASC LIMIT 1)
     WHERE \`sym\` = ? AND \`founder_id\` IS NULL`, [sym, sym]);
}

/**
 * Empresa apagada: ofertas saem do ar, propostas e ações são devolvidas e fica registrado quem perdeu a
 * fatia. Tudo numa transação: ou acontece inteiro, ou nada muda. `payHolder(conn, id)` devolve as ações.
 */
function closeCompany(sym, adminId, payHolder) {
  const holdersOf = c => c.query('SELECT `user_id` FROM portfolios WHERE `sym` = ? AND `qty` > 0 ORDER BY `user_id`', [sym]).then(([rows]) => rows.map(r => r.user_id));
  return withTx(async (conn, holders) => {
    const owners = await lockOwners(conn, sym);
    const [props] = await conn.query('SELECT `buyer_id` FROM slice_proposals WHERE `sym` = ? AND `status` = "open" FOR UPDATE', [sym]);
    await lockUsers(conn, [...props.map(p => p.buyer_id), ...holders]);
    // Com a empresa travada, as ordens em andamento já terminaram e as próximas a encontram encerrada.
    // Devolver com ela aberta pagaria duas vezes a quem vendesse no meio.
    await conn.query("UPDATE companies SET `status` = 'deleted', `demand` = 0, `supply` = 0 WHERE `sym` = ?", [sym]);
    if (JSON.stringify(await holdersOf(conn)) !== JSON.stringify(holders)) throw changed('Os acionistas da empresa mudaram agora. Tente de novo.');
    await cancelOffersOf(conn, '`sym` = ?', [sym], 'A empresa foi encerrada.');
    await refundProposalsOf(conn, '`sym` = ?', [sym], 'A empresa foi encerrada.');
    const refunds = [];
    for (const id of holders) refunds.push(await payHolder(conn, id));
    if (owners.rows.length) await dropOwners(conn, sym, owners, adminId);
    return refunds.filter(Boolean);
  }, holdersOf);
}

async function dropOwners(conn, sym, owners, adminId) {
  await conn.query('DELETE FROM company_owners WHERE `sym` = ?', [sym]);
  const [people] = await conn.query('SELECT `id`, `nick`, `name` FROM users WHERE `id` IN (?)', [owners.rows.map(o => o.user_id).concat(adminId || '')]);
  const nm = id => nameOf(people.find(p => p.id === id));
  await writeLog(conn, {
    kind: 'admin_owners', status: 'review', sym, buyerId: adminId, buyerName: nm(adminId),
    note: `${nm(adminId)} apagou a empresa. Os sócios perderam as fatias, sem receber nada por elas.`,
    lines: owners.rows.map(o => [`Fatia de ${nm(o.user_id)}`, pctTxt(owners.share(o.user_id)), pctTxt(0)]),
  });
}

/** Conta apagada: devolve o que outros reservaram para ela e tira as ofertas do ar. */
const closeAccount = uid => withTx(async conn => {
  await cancelOffersOf(conn, '`seller_id` = ?', [uid], 'A conta do vendedor foi apagada.');
  await refundProposalsOf(conn, '(`seller_id` = ? OR `buyer_id` = ?)', [uid, uid], 'A conta de um dos jogadores foi apagada.');
});

// ── Dados da tela ─────────────────────────────────────────────────────────

async function peopleMap(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return {};
  // só o tamanho da foto: carregar a imagem de todos deixaria a tela lenta
  const [rows] = await pool.query(
    'SELECT `id`, `nick`, `name`, `role`, `avatar`, `photo`, COALESCE(LENGTH(`photo_data`), 0) AS len FROM users WHERE `id` IN (?)', [uniq]);
  const legacy = p => (p && String(p).startsWith('/uploads/') ? p : null);
  return Object.fromEntries(rows.map(u => [u.id, { id: u.id, name: nameOf(u), avatar: u.avatar, photo: u.len > 0 ? `/api/users/${u.id}/photo` : legacy(u.photo), team: isTeam(u) }]));
}
const ghost = id => ({ id, name: 'Conta apagada', avatar: null, photo: null, gone: true });

async function getState(uid) {
  const [state, [[me]]] = await Promise.all([
    readState(), pool.query('SELECT `balance`, `role`, `joined` FROM users WHERE `id` = ?', [uid])]);
  if (state.mode === 'team' && !isTeam(me)) throw new Refused('A aba Sócios ainda não abriu.', {}, 403);
  const [[companies], [owners], [offers], [props], week, myWeek] = await Promise.all([
    pool.query('SELECT `sym`, `name`, `founder_id` FROM companies WHERE `status` != "deleted" ORDER BY `name`'),
    pool.query('SELECT `sym`, `user_id`, `pct` FROM company_owners'),
    pool.query('SELECT * FROM slice_offers WHERE `status` = "open" ORDER BY `id` DESC'),
    pool.query('SELECT * FROM slice_proposals WHERE `status` = "open" AND (`buyer_id` = ? OR `seller_id` = ?) ORDER BY `id` DESC', [uid, uid]),
    weekRevenue(pool), weekRevenue(pool, uid),
  ]);
  const people = await peopleMap([...owners.map(o => o.user_id), ...offers.map(o => o.seller_id), ...props.flatMap(p => [p.buyer_id, p.seller_id])]);
  const who = id => {
    const { team, ...p } = people[id] || ghost(id);
    return state.mode === 'team' && !team ? { ...p, off: true } : p; // nesta fase, só dá para negociar com a equipe
  };
  const up = s => String(s).toUpperCase();
  const list = companies.map(c => {
    const own = owners.filter(o => up(o.sym) === up(c.sym));
    const rate = own.reduce((a, o) => a + o.pct, 0), w = week[up(c.sym)] || { total: 0, pace: 0, peak: null };
    return {
      sym: up(c.sym), name: c.name, rate: Math.round(rate * 1e6) / 1e6, week: w.total, pace: w.pace, peak: w.peak,
      owners: own.map(o => ({ ...who(o.user_id), share: rate > 0 ? round2(o.pct / rate * 100) : 0, founder: o.user_id === c.founder_id })).sort((a, b) => b.share - a.share),
    };
  }).filter(c => c.owners.length);
  const bySym = Object.fromEntries(list.map(c => [c.sym, c]));
  const card = (x, person) => ({ id: x.id, sym: up(x.sym), share: x.share, price: x.price, at: Number(x.created_at), who: person });
  const locked = Date.now() < state.lockedUntil;
  return {
    mode: state.mode, can: state.mode !== 'paused' && !locked, opensAt: locked ? state.lockedUntil : 0, buyFrom: buyFrom(me),
    balance: me ? round2(me.balance) : 0,
    reserved: round2(props.filter(p => p.buyer_id === uid).reduce((a, p) => a + p.price, 0)),
    companies: list,
    offers: offers.filter(o => bySym[up(o.sym)]).map(o => ({ ...card(o, who(o.seller_id)), mine: o.seller_id === uid })),
    mine: list.flatMap(c => {
      const o = c.owners.find(x => x.id === uid);
      return o ? [{ sym: c.sym, name: c.name, share: o.share, founder: o.founder, week: myWeek[c.sym]?.total || 0 }] : [];
    }).sort((a, b) => b.share - a.share),
    weekTotal: round2(Object.values(myWeek).reduce((a, w) => a + w.total, 0)),
    received: props.filter(p => p.seller_id === uid).map(p => card(p, who(p.buyer_id))),
    sent: props.filter(p => p.buyer_id === uid).map(p => card(p, who(p.seller_id))),
  };
}

/** Fatias de um jogador, para o perfil público. Sem valores em dinheiro. */
async function slicesOf(uid) {
  const [mine] = await pool.query('SELECT `sym`, `pct` FROM company_owners WHERE `user_id` = ?', [uid]);
  if (!mine.length) return [];
  const syms = mine.map(r => r.sym);
  const [companies] = await pool.query('SELECT `sym`, `name`, `founder_id` FROM companies WHERE `status` != "deleted" AND `sym` IN (?)', [syms]);
  const [totals] = await pool.query('SELECT `sym`, SUM(`pct`) AS total FROM company_owners WHERE `sym` IN (?) GROUP BY `sym`', [syms]);
  const find = (list, sym) => list.find(x => x.sym.toUpperCase() === sym.toUpperCase());
  return mine.flatMap(r => {
    const c = find(companies, r.sym), t = find(totals, r.sym);
    return c && t && t.total > 0 ? [{ sym: c.sym, name: c.name, share: round2(r.pct / t.total * 100), founder: c.founder_id === uid }] : [];
  }).sort((a, b) => b.share - a.share);
}

// ── Registro para a Admin ─────────────────────────────────────────────────

const LOG_TYPES = {
  sale: "`kind` = 'sale'", offer: "`kind` IN ('offer', 'offer_cancelled')",
  proposal: "`kind` IN ('proposal', 'proposal_refused', 'proposal_cancelled')",
  blocked: "`kind` = 'blocked'", review: "`status` = 'review'",
};

async function getLog(type, limit = 200) {
  if (type === 'payout') return getPayouts(limit);
  const where = Object.hasOwn(LOG_TYPES, type) ? 'WHERE ' + LOG_TYPES[type] : '';
  const [rows] = await pool.query(`SELECT * FROM slice_log ${where} ORDER BY \`id\` DESC LIMIT ?`, [limit]);
  return rows.map(r => {
    let d = {};
    try { d = typeof r.detail === 'string' ? JSON.parse(r.detail) : (r.detail || {}); } catch (_) {}
    return { id: r.id, ts: Number(r.ts), kind: r.kind, status: r.status, sym: r.sym, share: r.share, price: r.price,
      seller: r.seller_name, buyer: r.buyer_name, note: r.note, lines: d.lines || [], checks: d.checks || [] };
  });
}

/** Repasses: uma linha por compra ou venda de ações, com a parte de cada sócio. */
async function getPayouts(limit) {
  const [rows] = await pool.query('SELECT * FROM dividends ORDER BY `id` DESC LIMIT ?', [limit * 3]);
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.sym}|${r.ts}|${r.trader_name}|${r.trade_total}|${r.type}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.values()].slice(0, limit).map(g => {
    const paid = round2(g.reduce((a, r) => a + r.fee, 0)), rate = g.reduce((a, r) => a + r.pct, 0), f = g[0];
    return { id: 'R' + f.id, ts: Number(f.ts), kind: 'payout', sym: f.sym, share: null, price: paid,
      status: Math.abs(paid - f.trade_total * rate / 100) <= 0.01 * g.length ? 'ok' : 'review', seller: null, buyer: `${g.length} ${g.length > 1 ? 'sócios' : 'sócio'}`,
      note: `${f.trader_name || 'Um jogador'} ${f.type === 'buy' ? 'comprou' : 'vendeu'} ${brl(f.trade_total)} em ações. ${pctTxt(rate)} foi para os sócios.`,
      lines: g.map(r => [`Recebido por ${r.owner_name || 'sócio'}`, null, brl(r.fee)]),
      checks: [['Repasse é a porcentagem certa do valor negociado', Math.abs(paid - f.trade_total * rate / 100) <= 0.01 * g.length]] };
  });
}

async function getLogSummary() {
  // "hoje" pelo horário de Brasília (UTC-3, sem horário de verão)
  const start = Math.floor((Date.now() - 3 * 3600000) / DAY) * DAY + 3 * 3600000;
  const [state, [[o]], [[s]], [[p]], [[r]]] = await Promise.all([
    readState(),
    pool.query('SELECT COUNT(*) AS n FROM slice_offers WHERE `status` = "open"'),
    pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(`price`), 0) AS v FROM slice_log WHERE `kind` = "sale" AND `ts` >= ?', [start]),
    pool.query('SELECT COUNT(*) AS n, COALESCE(SUM(`price`), 0) AS v FROM slice_proposals WHERE `status` = "open"'),
    pool.query('SELECT COUNT(*) AS n FROM slice_log WHERE `status` = "review" AND `ts` >= ?', [Date.now() - 7 * DAY]),
  ]);
  return { salesToday: s.n, volumeToday: round2(Number(s.v)), reserved: round2(Number(p.v)), review: r.n,
    mode: state.mode, opensAt: Date.now() < state.lockedUntil ? state.lockedUntil : 0, offers: o.n, proposals: p.n };
}

module.exports = {
  Refused, withTx, isRetryable, retryDelay, writeBlocked, createOffer, cancelOffer, buyOffer, createProposal, closeProposal, acceptProposal,
  reservedMap, reservedOf, cashOf, releaseForFee, setOwnersByAdmin, setFounderIfMissing, closeCompany, closeAccount,
  getState, slicesOf, getLog, getLogSummary, lockUsers, modeNow, changeState, isTeam, changed,
};
