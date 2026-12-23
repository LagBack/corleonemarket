// Sócios: fatias de empresa negociadas só entre jogadores. Regras em data/socios.js.
const router = require('express').Router();
const socios = require('../data/socios');
const { requireAuth, requireMod, requireAdmin } = require('../middleware/auth');

/** Responde o resultado da ação; recusas viram mensagem para o jogador e linha no registro. */
const act = fn => async (req, res) => {
  try {
    res.json(await fn(req.session.userId, req));
  } catch (e) {
    if (e.refused) {
      if (e.ctx.action) await socios.writeBlocked(req.session.userId, e);
      return res.status(e.status).json({ error: e.message });
    }
    console.error('Sócios:', e);
    // conexão perdida: o banco pode ter gravado antes de a resposta se perder
    res.status(500).json({ error: e.fatal ? 'O banco de dados não respondeu. Confira se já aconteceu antes de tentar de novo.' : 'Não deu certo e nada mudou. Tente de novo.' });
  }
};
const id = req => {
  const n = Number(req.params.id);
  if (!Number.isSafeInteger(n) || n < 1) throw new socios.Refused('Pedido inválido.');
  return n;
};

router.get('/', requireAuth, act(uid => socios.getState(uid)));

router.post('/offers', requireAuth, act((uid, req) => socios.createOffer(uid, req.body || {})));
router.delete('/offers/:id', requireAuth, act((uid, req) => socios.cancelOffer(uid, id(req))));
router.post('/offers/:id/buy', requireAuth, act((uid, req) => socios.buyOffer(uid, id(req))));

router.post('/proposals', requireAuth, act((uid, req) => socios.createProposal(uid, req.body || {})));
router.post('/proposals/:id/accept', requireAuth, act((uid, req) => socios.acceptProposal(uid, id(req))));
router.post('/proposals/:id/refuse', requireAuth, act((uid, req) => socios.closeProposal(uid, id(req), 'refuse')));
router.post('/proposals/:id/cancel', requireAuth, act((uid, req) => socios.closeProposal(uid, id(req), 'cancel')));

// Abrir para todos, pausar ou devolver tudo o que está em aberto
router.post('/state', requireAdmin, act((uid, req) => socios.changeState(uid, (req.body || {}).action)));

// Registro para a equipe. Não existe rota para editar ou apagar.
router.get('/log', requireMod, act(async (_uid, req) => ({
  rows: await socios.getLog(String(req.query.type || 'all')), summary: await socios.getLogSummary(),
})));

const STATUS = { ok: 'Confere', review: 'Revisar', blocked: 'Bloqueada' };
const KIND = {
  offer: 'Oferta publicada', offer_cancelled: 'Oferta retirada', sale: 'Venda concluída', proposal: 'Proposta enviada',
  proposal_refused: 'Proposta recusada', proposal_cancelled: 'Proposta cancelada', blocked: 'Tentativa bloqueada',
  admin_owners: 'Sócios alterados pela Admin', admin_mode: 'Aba aberta ou pausada', payout: 'Repasse pago',
};
router.get('/log.csv', requireMod, async (req, res) => {
  try {
    const rows = await socios.getLog(String(req.query.type || 'all'), 5000);
    const cell = v => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(,\d+)?$/.test(s)) s = "'" + s; // apelido não pode virar fórmula na planilha
      return `"${s.replace(/"/g, '""')}"`;
    };
    const num = n => (n == null ? '' : String(n).replace('.', ','));
    const when = ts => new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }).replace(',', '');
    const lines = [['Registro', 'Data e hora (Brasília)', 'O que aconteceu', 'Empresa', 'Fatia %', 'Valor R$', 'Vendedor', 'Comprador ou autor', 'Conferência', 'Observação', 'Antes e depois']]
      .concat(rows.map(r => [r.id, when(r.ts), KIND[r.kind] || r.kind, r.sym, num(r.share), num(r.price), r.seller, r.buyer, STATUS[r.status], r.note,
        r.lines.map(l => `${l[0]}: ${l[1] === null ? '' : l[1] + ' → '}${l[2]}`).join(' | ')]));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="registro-socios.csv"');
    res.send('\uFEFF' + lines.map(l => l.map(cell).join(';')).join('\r\n'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
