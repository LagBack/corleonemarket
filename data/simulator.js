// ── MARKET SIMULATOR (MySQL-backed) ──
const pool = require('./mysql');
const econEngine = require('./economic-engine');
const { withTx } = require('./socios');
const { logAdmin, TZ } = require('./admin-log');

const TICK_MS = 2500;
const CLAIM_MS = TICK_MS * 0.8;     // com mais de uma cópia do servidor ligada, só uma move os preços
const STUCK_MS = 60000;             // passo que não termina em 1 min: conexão com o banco travada
const FEE_CHECK_MS = 60000;         // verifica uma vez por minuto se há cobrança pendente
const HISTORY_EVERY  = 10;          // o gráfico ganha um ponto a cada 10 passos (25 s)…
const HISTORY_POINTS = 80;          // …e mostra os últimos 80 (cerca de 33 min)
let tickTimer      = null;
let eventTimer     = null;
let feeTimer       = null;
let tickCount      = 0;
let runningSince   = 0;             // início do passo em andamento
let lastStepAt     = 0;             // quando esta cópia do servidor moveu os preços pela última vez
let lastError      = '';

// ── Random market events ──
const EVENTS = [
  { name: 'Escândalo contábil',      demandDelta: -0.15, supplyDelta: +0.15, priceFactor: 0.92 },
  { name: 'Resultado trimestral ruim', demandDelta: -0.10, supplyDelta: +0.10, priceFactor: 0.95 },
  { name: 'Resultado trimestral bom',  demandDelta: +0.10, supplyDelta: -0.10, priceFactor: 1.04 },
  { name: 'Insider selling',           demandDelta: -0.12, supplyDelta: +0.12, priceFactor: 0.94 },
  { name: 'Contrato bilionário',       demandDelta: +0.12, supplyDelta: -0.12, priceFactor: 1.05 },
  { name: 'Investigação regulatória',  demandDelta: -0.18, supplyDelta: +0.08, priceFactor: 0.90 },
  { name: 'IPO secundário',            demandDelta: -0.08, supplyDelta: +0.18, priceFactor: 0.96 },
  { name: 'Aquisição estratégica',     demandDelta: +0.08, supplyDelta: -0.08, priceFactor: 1.03 },
];

function parseHistory(raw) {
  try { return (typeof raw === 'string' ? JSON.parse(raw) : raw) || []; } catch { return []; }
}

// ── Abertura, máxima e mínima do dia ─────────────────────────────
// O dia vira à 0h de Brasília. A data fica gravada em `day_reset_at`: reiniciar o servidor não
// apaga o que já houve hoje, e, se ele estava desligado na virada, o dia começa quando ele voltar.
const dayKey = ts => new Date(Number(ts) || 0).toLocaleDateString('en-CA', { timeZone: TZ });

/** Como ficam os números do dia quando o preço de `s` passa a ser `newPrice`. */
function dayAfter(s, newPrice, now) {
  const isNew = !(s.day_open > 0 && s.day_high > 0 && s.day_low > 0) || dayKey(s.day_reset_at) !== dayKey(now);
  const [open, high, low] = isNew ? [s.price, s.price, s.price] : [s.day_open, s.day_high, s.day_low];
  return {
    isNew, open,
    high: Math.max(high, s.price, newPrice), // s.price: a Admin pode ter mudado o preço desde o último passo
    low:  Math.min(low,  s.price, newPrice),
    resetAt: isNew ? now : s.day_reset_at,
  };
}

/** Recomeça do preço atual (botão "Abrir mercado" da Admin). */
async function resetDayCounters() {
  const now = Date.now();
  try {
    await pool.query('UPDATE companies SET `day_open`=`price`, `day_high`=`price`, `day_low`=`price`, `day_reset_at`=?, `updated`=?', [now, now]);
    return true;
  } catch(e) { return false; }
}

// ── Passo do mercado ─────────────────────────────────────────────
async function tick() {
  const started = Date.now();
  if (runningSince && started - runningSince < STUCK_MS) return; // o anterior ainda está gravando
  runningSince = started;
  try {
    // A cópia que marca o passo primeiro move os preços; as outras pulam a vez. Sem isso, duas cópias
    // ligadas dobram a velocidade do mercado. Data no futuro (relógio acertado) não pode parar tudo.
    const [claim] = await pool.query(
      'UPDATE market_state SET `updated` = ? WHERE `id` = 1 AND `open` = 1 AND (`updated` <= ? OR `updated` > ?)',
      [started, started - CLAIM_MS, started + STUCK_MS]);
    if (claim.affectedRows) await runStep();
    lastError = '';
  } catch (e) {
    if (e.message !== lastError) console.error('Simulador:', e.message); // o mesmo erro a cada 2,5 s encheria o log
    lastError = e.message;
  } finally {
    if (runningSince === started) runningSince = 0;
  }
}

/**
 * Move todos os preços um passo. As empresas ficam travadas do começo ao fim: uma ordem, um evento
 * ou uma mudança da Admin no mesmo instante espera a vez, em vez de ser apagada pelo passo.
 */
async function runStep() {
  const now = lastStepAt = Date.now();
  const addPoint = ++tickCount % HISTORY_EVERY === 0;

  const newDay = await withTx(async conn => {
    const [stocks] = await conn.query("SELECT * FROM companies WHERE `status` != 'deleted' ORDER BY `sym` FOR UPDATE");
    let started = false;
    for (const s of stocks) {
      if (s.status !== 'active') { // suspensa: o preço não anda, mas o dia vira
        const day = dayAfter(s, s.price, now);
        if (day.isNew) await conn.query('UPDATE companies SET `day_open`=?, `day_high`=?, `day_low`=?, `day_reset_at`=? WHERE `sym`=?', [day.open, day.high, day.low, day.resetAt, s.sym]);
        continue;
      }

      const dr = s.demand / (s.demand + s.supply + 0.001);
      const drift = (dr - 0.5) * 0.003;
      const noise = (Math.random() - 0.5) * (s.vol || 0.015);
      const reversion = (s.open - s.price) / s.open * 0.002;

      let spike = 0;
      if (Math.random() < 0.015) {
        spike = (Math.random() < 0.45 ? 1 : -1) * (0.01 + Math.random() * 0.025);
      }

      const factor = 1 + drift + noise + reversion + spike;
      const floor  = s.open * 0.10;
      const newPrice = Math.max(floor, Math.round(s.price * factor * 100) / 100);

      // Demand/supply drift back toward 0.5 (reversion to neutral)
      const demand = Math.max(0.05, Math.min(0.95,
        s.demand * 0.995 + 0.5 * 0.005 + (Math.random() - 0.51) * 0.016));
      const supply = Math.max(0.05, Math.min(0.95,
        s.supply * 0.995 + 0.5 * 0.005 + (Math.random() - 0.49) * 0.016));

      const day = dayAfter(s, newPrice, now);
      if (day.isNew) started = true;

      await conn.query(
        `UPDATE companies SET \`price\`=?, \`demand\`=?, \`supply\`=?, \`volume\`=LEAST(\`volume\` + ?, 2147483647),
           \`day_open\`=?, \`day_high\`=?, \`day_low\`=?, \`day_reset_at\`=?, \`updated\`=?${addPoint ? ', `price_history`=?' : ''} WHERE \`sym\`=?`,
        [newPrice, demand, supply, Math.floor(Math.random() * 200 + 30), day.open, day.high, day.low, day.resetAt, now,
         ...(addPoint ? [JSON.stringify([...parseHistory(s.price_history), newPrice].slice(-HISTORY_POINTS))] : []), s.sym]
      );
    }
    return started;
  });

  if (newDay) await logAdmin('🌅 Novo dia: abertura, máxima e mínima recomeçam do preço atual');
}

// Fire a random news event on one stock every ~90s
async function fireRandomEvent() {
  if (Date.now() - lastStepAt > 2 * TICK_MS) return; // é outra cópia que está movendo os preços
  try {
    const [[market]] = await pool.query('SELECT `open` FROM market_state WHERE `id` = 1');
    if (!market || !market.open) return;

    const [rows] = await pool.query("SELECT `sym` FROM companies WHERE `status` = 'active'");
    if (!rows.length) return;

    const { sym } = rows[Math.floor(Math.random() * rows.length)];
    const event   = EVENTS[Math.floor(Math.random() * EVENTS.length)];

    // Preço, dia e gráfico na mesma transação, com a empresa travada
    const target = await withTx(async conn => {
      const [[s]] = await conn.query("SELECT * FROM companies WHERE `sym` = ? AND `status` = 'active' FOR UPDATE", [sym]);
      if (!s) return null;
      const now = Date.now();
      const newPrice = Math.max(s.open * 0.10, Math.round(s.price * event.priceFactor * 100) / 100);
      const day = dayAfter(s, newPrice, now);
      await conn.query(
        `UPDATE companies SET \`price\`=?, \`demand\`=LEAST(GREATEST(\`demand\` + ?, 0.05), 0.95), \`supply\`=LEAST(GREATEST(\`supply\` + ?, 0.05), 0.95),
           \`day_open\`=?, \`day_high\`=?, \`day_low\`=?, \`day_reset_at\`=?, \`price_history\`=?, \`updated\`=? WHERE \`sym\`=?`,
        [newPrice, event.demandDelta, event.supplyDelta, day.open, day.high, day.low, day.resetAt,
         JSON.stringify([...parseHistory(s.price_history), newPrice].slice(-HISTORY_POINTS)), now, sym]
      );
      return { sym, price: s.price, newPrice };
    });
    if (!target) return;

    logAdmin(`📰 EVENTO [${target.sym}]: ${event.name} (${event.priceFactor >= 1 ? '+' : ''}${((event.priceFactor - 1) * 100).toFixed(0)}%) — R$${Number(target.price).toFixed(2)} → R$${target.newPrice.toFixed(2)}`);

    console.log(`📰 Evento: ${target.sym} — ${event.name}`);
  } catch(e) {
    console.error('Error firing random event:', e.message);
  }
}

async function start() {
  if (tickTimer) return;

  try {
    // A versão anterior gravava a data (em milissegundos) no lugar do preço ao virar o dia
    await pool.query('UPDATE companies SET `day_open`=`price`, `day_high`=`price`, `day_low`=`price` WHERE `day_open` > 1e11 OR `day_high` > 1e11 OR `day_low` > 1e11');

    // Seed priceHistory for any stock that lacks it
    const [stocks] = await pool.query("SELECT `sym`, `price`, `open`, `price_history` FROM companies WHERE `status` = 'active'");
    for (const s of stocks) {
      if (parseHistory(s.price_history).length >= 2) continue;
      const hist = [];
      let p = s.price;
      for (let i = 0; i < 60; i++) {
        p = Math.max(s.open * 0.10,
          Math.round(p * (1 + (Math.random() - 0.5) * 0.005) * 100) / 100);
        hist.push(p);
      }
      await pool.query('UPDATE companies SET `price_history`=? WHERE `sym`=?', [JSON.stringify(hist), s.sym]);
    }
  } catch (e) { console.error('Simulador:', e.message); }
  if (tickTimer) return; // ligado duas vezes ao mesmo tempo: um relógio só

  tickTimer     = setInterval(tick, TICK_MS);
  eventTimer    = setInterval(fireRandomEvent, 80000 + Math.random() * 40000);

  // ── Cobranças automáticas ──────────────────────────────────
  // O controle do que já foi cobrado fica no banco (economic_fees), então
  // reiniciar o servidor ou rodar mais de uma cópia não duplica cobrança.
  feeTimer = setInterval(() => {
    econEngine.runScheduledFees().catch(e => console.error('Cobrança automática:', e.message));
  }, FEE_CHECK_MS);

  console.log(`📈 Simulador iniciado (tick ${TICK_MS}ms | eventos ~90s)`);
}

function stop() {
  if (tickTimer)          { clearInterval(tickTimer);     tickTimer      = null; }
  if (eventTimer)         { clearInterval(eventTimer);    eventTimer     = null; }
  if (feeTimer)           { clearInterval(feeTimer);      feeTimer       = null; }
}

module.exports = { start, stop, tick, resetDayCounters };
