// ── Log administrativo (tabela admin_events) ──────────────────────────
// Ponto único de gravação. Nunca lança erro (o log não pode derrubar uma
// ordem ou uma cobrança), mas a falha aparece no console do servidor.

const pool = require('./mysql');

const TZ = 'America/Sao_Paulo';

function brtTime(date = new Date()) {
  return date.toLocaleTimeString('pt-BR', { timeZone: TZ });
}

async function logAdmin(msg) {
  const now = new Date();
  try {
    await pool.query('INSERT INTO admin_events (`t`, `msg`, `ts`) VALUES (?, ?, ?)',
      [brtTime(now), String(msg).slice(0, 500), now.getTime()]);
  } catch (e) {
    console.error('❌ Falha ao gravar no log administrativo:', e.message, '|', msg);
  }
}

module.exports = { logAdmin, brtTime, TZ };
