// ── SÓCIOS ── fatias de empresa compradas e vendidas só entre jogadores.
// Carrega depois de app.js e social-notifications.js (usa GET, POST, DEL, CU, escapeHtml…).

let soData = null;            // última resposta de GET /api/socios
let soTab = 'comprar';        // comprar | fatias | propostas
let soTimer = null;
let soForm = null;            // janela aberta: { kind, sym, sellerId, share, price (texto digitado), max }
let soMsgTimer = null;

// ── Textos e contas ──
const soNum = (n, d = 2) => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: d });
const soBrl = n => 'R$' + Number(n).toLocaleString('pt-BR', Math.abs(n) < 1000 && n % 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 });
/** Preço exato: mostra os centavos quando existem. */
const soPrice = n => 'R$' + Number(n).toLocaleString('pt-BR', { minimumFractionDigits: Math.round(n * 100) % 100 ? 2 : 0, maximumFractionDigits: 2 });
const soPct = n => soNum(n) + '%';

/** Preço digitado no jeito brasileiro: "150.000" é 150 mil e "1.234,56" tem centavos. NaN se não der para entender. */
function soParsePrice(text) {
  let s = String(text == null ? '' : text).replace(/[R$\s]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^\d+(\.\d{0,2})?$/.test(s) ? Number(s) : NaN;
}
const soWhen = ts => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} às ${p.hour}:${p.minute}`;
};
const soHour = ts => soWhen(ts).split(' às ')[1];
const soCompany = sym => soData.companies.find(c => c.sym === sym) || { sym, name: sym, week: 0, pace: 0, peak: null, rate: 0, owners: [] };
const soWeek = (sym, share) => soCompany(sym).week * share / 100;
const soPace = (sym, share) => soCompany(sym).pace * share / 100;
/** Quanto rendeu de fato na semana, avisando quando um dia só puxou o total para cima. */
function soWeekText(sym, share) {
  const c = soCompany(sym), total = `Últimos 7 dias: ${soBrl(soWeek(sym, share))}`;
  return c.peak ? `${total}. ${c.peak.part > 99 ? 'Tudo' : c.peak.part + '%'} veio de um dia só, ${c.peak.day}.` : `${total}.`;
}
const soPerMillion = (sym, share) => 1e6 * soCompany(sym).rate / 100 * share / 100;
const soListed = sym => soData.offers.filter(o => o.mine && o.sym === sym).reduce((a, o) => a + o.share, 0);

/** Em quantos dias a fatia devolve o preço, no ritmo de um dia comum (sem o melhor dia da semana). */
function soPayback(sym, share, price) {
  const c = soCompany(sym), perDay = soPace(sym, share);
  if (!(price > 0)) return 'digite um preço';
  if (perDay < 0.01) return c.week ? 'pouco movimento' : 'sem movimento';
  const days = Math.max(1, Math.round(price / perDay));
  return days > 9999 ? 'mais de 9.999 dias' : `${soNum(days)} ${days === 1 ? 'dia' : 'dias'}`;
}

/** O preço é livre. Quem vai pagar vê um aviso quando a fatia levaria 2 anos ou mais para devolver o valor. */
function soCaution(sym, share, price) {
  const perDay = soPace(sym, share);
  if (!(price > 0)) return '';
  if (perDay < 0.01) return soCompany(sym).week ? 'Pouco movimento: num dia comum, essa fatia quase não rende.' : 'Empresa parada: hoje essa fatia não rende nada.';
  const years = Math.floor(price / perDay / 365);
  return years >= 2 ? `Preço alto: nesse ritmo, ela leva mais de ${Math.min(100, years)} anos para se pagar.` : '';
}

// ── Peças ──
const soRow = (label, value, cls = '') => `<div class="tib-row"><span class="so-dim">${label}</span><span class="mono ${cls}">${value}</span></div>`;

function soAvatar(p, size = 36) {
  const emoji = normalizeAvatar(p.avatar);
  // o número muda de hora em hora: foto nova aparece sem recarregar a imagem a cada atualização
  const img = p.photo ? `<img src="${escapeHtml(p.photo)}?h=${Math.floor(Date.now() / 3600000)}" alt="${emoji}" onerror="this.parentElement.textContent=this.alt">` : emoji;
  return `<span class="uav" style="width:${size}px;height:${size}px;font-size:${Math.round(size / 2)}px">${img}</span>`;
}

/** Foto, nome e data de quem fez a oferta ou a proposta. Tocar abre o perfil. */
function soPerson(p, sub, prefix = '') {
  if (p.gone) return `<span class="so-line">${soAvatar(p)}<span class="so-min"><span class="so-name">${prefix}${escapeHtml(p.name)}</span><span class="so-dim so-small">${sub}</span></span></span>`;
  return `<button type="button" class="so-person" data-so="profile" data-id="${escapeHtml(p.id)}" title="Ver perfil">
    ${soAvatar(p)}<span class="so-min"><span class="so-name">${prefix}${escapeHtml(p.name)}</span><span class="so-dim so-small">${sub}</span></span></button>`;
}

const soTag = (sym, name) => `<div class="so-line"><span class="sym-tag">${escapeHtml(sym)}</span><span class="so-name so-cut">${escapeHtml(name)}</span></div>`;

/** Barras de 0 a 100%: quanto da empresa inteira é do jogador. */
function soBars(list, week) {
  return `<div class="so-list so-bars">${list.map(m => `<div>
    <div class="so-line" style="justify-content:space-between"><span class="so-line so-min"><span class="sym-tag">${escapeHtml(m.sym)}</span><span class="so-name so-cut" style="font-size:12px">${escapeHtml(m.name)}</span></span><span class="mono" style="font-size:15px">${soPct(m.share)}</span></div>
    <div class="so-bar" role="img" aria-label="${soPct(m.share)} da empresa"><i style="width:${Math.min(100, m.share)}%"></i></div>
    <div class="so-dim so-small">${week ? `Rendeu ${soBrl(m.week)} em 7 dias` : m.founder ? 'Fundador' : 'Sócio'}</div>
  </div>`).join('')}</div>`;
}

// ── Página ──
async function renderSocios() {
  clearInterval(soTimer);
  soTimer = setInterval(() => {
    if (!CU || !document.getElementById('p-socios').classList.contains('active')) return clearInterval(soTimer);
    if (!document.hidden) soLoad();
  }, 15000);
  if (soData) soPaint();
  else {
    for (const id of ['so-notice', 'so-stats', 'so-intro', 'so-tabs', 'so-msg']) document.getElementById(id).innerHTML = '';
    document.getElementById('so-body').innerHTML = '<p class="page-hint">Carregando…</p>';
  }
  await soLoad();
}

async function soLoad() {
  try {
    const data = await GET('socios');
    if (!Array.isArray(data.companies)) throw new Error('A aba Sócios está sendo atualizada. Volte em alguns minutos.');
    const changed = JSON.stringify(data) !== JSON.stringify(soData);
    soData = data;
    if (CU) CU.balance = data.balance;
    if (changed || !document.getElementById('so-body').innerHTML) soPaint();
  } catch (e) {
    if (!soData) document.getElementById('so-body').innerHTML = `<p class="page-hint">${escapeHtml(e.message)}</p>`;
  }
}

function soMsg(text, type = 'ok') {
  const el = document.getElementById('so-msg');
  clearTimeout(soMsgTimer);
  el.innerHTML = `<div class="alert ${type}" role="status" style="margin:0;font-size:13px">${escapeHtml(text)}</div>`;
  soMsgTimer = setTimeout(() => { el.innerHTML = ''; }, 9000);
}

function soIntroSeen(set) {
  try {
    if (set) localStorage.setItem('corleone-socios-intro', '1');
    return localStorage.getItem('corleone-socios-intro') === '1';
  } catch (_) { return !!set; }
}

/** Por que não dá para negociar agora. */
function soNotice(d) {
  const box = (title, text) => `<div class="trade-info-box" role="status" style="margin:0"><b class="so-gold">${title}</b> ${text}</div>`;
  if (d.mode === 'paused') return box('Negociações pausadas.', 'Você ainda pode cancelar ofertas e propostas. As fatias continuam rendendo.');
  const team = d.opensAt ? `Dá para negociar a partir das ${soHour(d.opensAt)}.`
    : 'O que vocês negociarem aqui já vale.' + (canAccessFullAdmin() ? ' Para abrir aos jogadores, vá em Admin.' : '');
  return (d.mode === 'team' ? box('Só a equipe vê esta aba.', team) : '')
    + (d.buyFrom ? box('Sua conta é nova.', `Contas com menos de 7 dias ainda não compram fatias. A sua libera em ${soWhen(d.buyFrom)}.`) : '');
}

function soPaint() {
  const d = soData;
  document.getElementById('so-notice').innerHTML = soNotice(d);
  document.getElementById('so-stats').innerHTML = `
    <div class="stat"><div class="stat-label">Saldo livre</div><div class="stat-val">R$${fmtN(d.balance)}</div></div>
    <div class="stat"><div class="stat-label">Reservado</div><div class="stat-val">R$${fmtN(d.reserved)}</div></div>
    <div class="stat"><div class="stat-label">Minhas fatias</div><div class="stat-val gold">${d.mine.length}</div></div>
    <div class="stat"><div class="stat-label">Renda em 7 dias</div><div class="stat-val green">R$${fmtN(d.weekTotal)}</div></div>`;
  document.getElementById('so-intro').innerHTML = soTab === 'comprar' && !soIntroSeen() ? `
    <section class="card">
      <div class="card-title" style="justify-content:space-between"><span>Como ser sócio</span><button class="btn btn-ghost btn-sm" data-so="intro">Entendi</button></div>
      <p style="font-size:14px;margin-bottom:12px">Compre uma fatia de uma empresa e receba parte de cada compra e venda de ações dela.</p>
      <div class="so-ex">
        <div><span class="so-dim">Alguém negocia ações da empresa</span><div class="mono">R$1.000.000</div></div>
        <div><span class="so-dim">0,5% vai para os sócios</span><div class="mono">R$5.000</div></div>
        <div><span class="so-dim">Quem tem uma fatia de 10% recebe</span><div class="mono so-green">R$500</div></div>
      </div>
      <p class="so-dim" style="font-size:12px;margin-top:12px">Cai no saldo na hora. É diferente de ter ações: a fatia rende com o movimento, não com a alta do preço. Só jogadores compram e vendem fatias.</p>
    </section>` : '';
  const tabs = [['comprar', 'Comprar'], ['fatias', 'Minhas fatias'], ['propostas', 'Propostas' + (d.received.length ? ` (${d.received.length})` : '')]];
  document.getElementById('so-tabs').innerHTML = tabs.map(([k, t]) =>
    `<button type="button" class="auth-tab ${k === soTab ? 'active' : ''}" data-so="tab" data-tab="${k}">${t}</button>`).join('');
  document.getElementById('so-body').innerHTML = { comprar: soViewBuy, fatias: soViewMine, propostas: soViewProposals }[soTab](d);
}

function soViewBuy(d) {
  const off = d.can && !d.buyFrom ? '' : 'disabled';
  const offers = d.offers.map(o => `<article class="card so-card">
      ${soPerson(o.who, `Pôs à venda em ${soWhen(o.at)}`)}
      <div class="so-top">${soTag(o.sym, soCompany(o.sym).name)}</div>
      <div class="so-price"><div><div class="stat-val">${soPct(o.share)}</div><div class="so-dim so-small">da empresa</div></div>
        <div style="text-align:right"><div class="mono so-gold" style="font-size:18px">${soPrice(o.price)}</div><div class="so-dim so-small">preço da fatia</div></div></div>
      <div class="trade-info-box">${soRow('Rende num dia comum', soBrl(soPace(o.sym, o.share)), 'so-green')}${soRow('Nesse ritmo, se paga em', soPayback(o.sym, o.share, o.price))}<div class="so-dim so-small">${soWeekText(o.sym, o.share)}</div></div>
      ${o.mine
        ? `<button class="btn btn-ghost" data-so="offer-cancel" data-id="${o.id}">Sua oferta · Cancelar</button>`
        : `<div class="so-btns"><button class="btn btn-ghost" data-so="propose" data-sym="${escapeHtml(o.sym)}" data-id="${escapeHtml(o.who.id)}" data-share="${o.share}" data-price="${o.price}" ${o.who.off ? 'disabled' : off}>Fazer proposta</button><button class="btn btn-gold" data-so="buy" data-id="${o.id}" ${o.who.off ? 'disabled' : off}>Comprar fatia</button></div>`}
    </article>`).join('');
  const companies = d.companies.map(c => `<div class="trade-info-box so-card">
      <div>${soTag(c.sym, c.name)}<div class="so-dim so-small" style="margin-top:5px">Num dia comum, rende ${soBrl(c.pace)} aos sócios<br>${soWeekText(c.sym, 100)}</div></div>
      ${c.owners.map(o => `<div class="so-line" style="justify-content:space-between">
        ${soPerson(o, `${soPct(o.share)} da empresa${o.founder ? ' · Fundador' : ''}`)}
        ${o.id === CU.id ? '<span class="so-dim so-small">Você</span>' : o.gone ? '' : o.off ? '<span class="so-dim so-small">Fora da equipe</span>' : `<button class="btn btn-ghost btn-sm" data-so="propose" data-sym="${escapeHtml(c.sym)}" data-id="${escapeHtml(o.id)}" aria-label="Fazer proposta a ${escapeHtml(o.name)}" ${off}>Propor</button>`}
      </div>`).join('')}
    </div>`).join('');
  return `${offers ? `<div class="so-list">${offers}</div><p class="so-dim" style="font-size:12px">O rendimento muda com o movimento de cada empresa. Se ninguém negociar, a fatia não rende. O dia comum é a média da semana sem o melhor dia, para um dia fora do normal não enganar.</p>`
      : '<section class="card"><div class="card-title">Fatias à venda <span class="ct-badge">0</span></div><p class="so-dim">Ninguém pôs fatia à venda agora. Você pode fazer uma proposta direto a um sócio, logo abaixo.</p></section>'}
    ${companies ? `<section class="card"><div class="card-title">Sócios de cada empresa</div><div class="so-list">${companies}</div></section>` : ''}`;
}

function soViewMine(d) {
  const chart = `<section class="card"><div class="card-title">Quanto tenho de cada empresa <span class="ct-badge">${d.mine.length}</span></div>
    ${d.mine.length ? soBars(d.mine, true) + '<p class="so-dim so-note">Cada barra cheia é a empresa inteira (100%). A parte dourada é a sua.</p>'
      : '<p class="so-dim">Você ainda não é sócio de nenhuma empresa. Compre sua primeira fatia em Comprar.</p>'}</section>`;
  const cards = d.mine.map(m => {
    const offer = d.offers.find(o => o.mine && o.sym === m.sym);
    return `<article class="card so-card">
      <div class="so-line"><span class="sym-tag">${escapeHtml(m.sym)}</span><span class="so-min" style="flex:1"><span class="so-name so-cut">${escapeHtml(m.name)}</span><span class="so-dim so-small">${m.founder ? 'Você é o fundador' : 'Você é sócio'}</span></span><span class="stat-val gold">${soPct(m.share)}</span></div>
      <div class="trade-info-box">${soRow('Rendeu nos últimos 7 dias', soBrl(m.week), 'so-green')}${soRow('Rende num dia comum', soBrl(soPace(m.sym, m.share)))}${soRow('A cada R$1 milhão negociado', soBrl(soPerMillion(m.sym, m.share)))}${soRow('Outros sócios têm', soPct(100 - m.share))}</div>
      ${offer ? `<div class="so-line" style="justify-content:space-between"><span class="so-sale" style="font-size:12px">${soPct(offer.share)} à venda por ${soPrice(offer.price)}<br><span class="so-dim so-small">desde ${soWhen(offer.at)}</span></span><button class="btn btn-ghost btn-sm" data-so="offer-cancel" data-id="${offer.id}">Cancelar oferta</button></div>`
        : `<button class="btn btn-gold" data-so="sell" data-sym="${escapeHtml(m.sym)}" ${d.can ? '' : 'disabled'}>Vender</button>`}
    </article>`;
  }).join('');
  return chart + (cards ? `<div class="so-list">${cards}</div>` : '');
}

function soViewProposals(d) {
  const received = d.received.map(p => {
    const mine = d.mine.find(m => m.sym === p.sym);
    return `<article class="trade-info-box so-card">
      ${soPerson(p.who, `Enviou em ${soWhen(p.at)}`)}
      <div style="font-size:14px">Oferece <span class="mono so-gold">${soPrice(p.price)}</span> por <b>${soPct(p.share)}</b> da ${escapeHtml(soCompany(p.sym).name)}</div>
      <div>${soRow('Essa fatia rende num dia comum', soBrl(soPace(p.sym, p.share)))}${soRow('Você ficaria com', soPct(Math.max(0, (mine ? mine.share : 0) - p.share)))}</div>
      <div class="so-btns"><button class="btn btn-ghost" data-so="refuse" data-id="${p.id}">Recusar</button><button class="btn btn-gold" data-so="accept" data-id="${p.id}" ${d.can ? '' : 'disabled'}>Aceitar</button></div>
    </article>`;
  }).join('');
  const sent = d.sent.map(p => `<article class="trade-info-box so-card">
      ${soPerson(p.who, `Você enviou em ${soWhen(p.at)}`, 'Para ')}
      <div style="font-size:14px"><span class="mono so-gold">${soPrice(p.price)}</span> por <b>${soPct(p.share)}</b> da ${escapeHtml(soCompany(p.sym).name)}</div>
      <p class="so-dim" style="font-size:12px">Esperando resposta. O valor está reservado e volta inteiro se a proposta for recusada ou cancelada. Até lá, ele continua contando para as taxas.</p>
      <button class="btn btn-ghost" data-so="proposal-cancel" data-id="${p.id}">Cancelar proposta</button>
    </article>`).join('');
  return `<section class="card"><div class="card-title">Querem comprar de você <span class="ct-badge">${d.received.length}</span></div>
      ${received ? `<div class="so-list">${received}</div>` : '<p class="so-dim">Nenhuma proposta esperando sua resposta.</p>'}</section>
    <section class="card"><div class="card-title">Você enviou <span class="ct-badge">${d.sent.length}</span></div>
      ${sent ? `<div class="so-list">${sent}</div>` : '<p class="so-dim">Você não tem propostas enviadas. Para fazer uma, vá em Comprar.</p>'}</section>`;
}

// ── Janelas ──
function soModal(html) {
  const m = document.getElementById('modal-content');
  m.className = 'modal so-modal';
  m.innerHTML = html + '<div id="so-form-msg"></div>';
  document.getElementById('modal-bg').classList.add('open');
}

function soOpenBuy(id) {
  const o = soData.offers.find(x => x.id === id);
  if (!o) return;
  const after = soData.balance - o.price, name = soCompany(o.sym).name;
  soModal(`<h2>Comprar ${soPct(o.share)} da ${escapeHtml(name)}</h2>
    ${soPerson(o.who, `Pôs à venda em ${soWhen(o.at)}`)}
    <div class="trade-info-box">${soRow('Você paga', soPrice(o.price))}${soRow('Seu saldo depois', after < 0 ? 'saldo insuficiente' : soPrice(after))}</div>
    <div class="trade-info-box">${soRow('A cada R$1 milhão negociado, você recebe', soBrl(soPerMillion(o.sym, o.share)), 'so-green')}${soRow('Rende num dia comum', soBrl(soPace(o.sym, o.share)))}${soRow('Nesse ritmo, se paga em', soPayback(o.sym, o.share, o.price))}<div class="so-dim so-small">${soWeekText(o.sym, o.share)}</div><div class="so-gold so-caution">${soCaution(o.sym, o.share, o.price)}</div></div>
    <p class="so-dim" style="font-size:12px">A fatia é sua até você vender ou a Admin encerrar a empresa. O rendimento não é garantido.</p>
    <div class="so-btns"><button class="btn btn-ghost" onclick="closeModal()">Voltar</button><button class="btn btn-gold" data-so="buy-ok" data-id="${o.id}" ${after < 0 ? 'disabled' : ''}>${after < 0 ? 'Falta saldo' : 'Confirmar'}</button></div>`);
}

function soOpenAccept(id) {
  const p = soData.received.find(x => x.id === id);
  if (!p) return;
  const mine = soData.mine.find(m => m.sym === p.sym), left = Math.max(0, (mine ? mine.share : 0) - p.share);
  soModal(`<h2>Vender ${soPct(p.share)} da ${escapeHtml(soCompany(p.sym).name)}</h2>
    ${soPerson(p.who, `Enviou a proposta em ${soWhen(p.at)}`)}
    <div class="trade-info-box">${soRow('Você recebe', soPrice(p.price), 'so-green')}${soRow('Você fica com', soPct(left))}${soRow('Essa fatia rende num dia comum', soBrl(soPace(p.sym, p.share)))}<div class="so-dim so-small">${soWeekText(p.sym, p.share)}</div></div>
    <p class="so-dim" style="font-size:12px">${left ? 'A venda não pode ser desfeita.' : 'Você deixa de ser sócio e para de receber desta empresa. A venda não pode ser desfeita.'}</p>
    <div class="so-btns"><button class="btn btn-ghost" onclick="closeModal()">Voltar</button><button class="btn btn-gold" data-so="accept-ok" data-id="${p.id}">Vender</button></div>`);
}

/** Janela de "Vender" (kind = sell) e de "Fazer proposta" (kind = propose). */
function soOpenForm(kind, sym, sellerId, share, price) {
  const c = soCompany(sym), seller = c.owners.find(o => o.id === (kind === 'sell' ? CU.id : sellerId));
  if (!seller) return;
  const max = kind === 'sell' ? Math.round((seller.share - soListed(sym)) * 100) / 100 : seller.share;
  if (max < 0.01) return;
  const step = max >= 2 ? 1 : 0.01;
  const start = Math.min(max, share || (step === 1 ? Math.min(kind === 'sell' ? 20 : 10, Math.floor(max)) : max));
  soForm = { kind, sym, sellerId, share: start, max, price: price > 0 ? soNum(price) : '' };
  soModal(`<h2>${kind === 'sell' ? 'Vender fatia da' : 'Proposta pela'} ${escapeHtml(c.name)}</h2>
    ${kind === 'propose' ? soPerson(seller, `Tem ${soPct(seller.share)} da empresa`, 'Para ') : ''}
    <div><div class="so-line" style="justify-content:space-between"><label for="so-share" style="font-size:14px;font-weight:600">${kind === 'sell' ? 'Quanto quer vender?' : 'Que fatia você quer?'}</label><span class="stat-val" id="so-share-v"></span></div>
      <input type="range" class="so-range" id="so-share" min="${step}" max="${step === 1 ? Math.ceil(max) : max}" step="${step}" value="${start}">
      ${kind === 'sell' ? '<div class="so-bar"><i id="so-keep-w"></i><i class="sale" id="so-sale-w"></i></div><div class="so-line" style="justify-content:space-between;font-size:12px;margin:6px 0"><span class="so-gold" id="so-keep-v"></span><span class="so-sale" id="so-sale-v"></span></div>' : ''}
      <p class="so-dim" style="font-size:12px" id="so-rule"></p></div>
    <div class="fg" style="margin:0"><label for="so-price">${kind === 'sell' ? 'Por quanto? (R$)' : 'Quanto você oferece? (R$)'}</label><input type="text" inputmode="decimal" autocomplete="off" id="so-price" placeholder="Ex.: 150.000" value="${soForm.price}"><div class="mono so-gold" id="so-price-v" style="font-size:12px;margin-top:5px;min-height:18px"></div></div>
    <div class="trade-info-box">${soRow('Essa fatia rende num dia comum', '<span id="so-pace"></span>')}${soRow('Por esse preço, se paga em', '<span id="so-days"></span>')}<div class="so-dim so-small" id="so-week"></div>${kind === 'propose' ? '<div class="so-gold so-caution" id="so-caution"></div>' : ''}</div>
    <div class="so-btns"><button class="btn btn-ghost" onclick="closeModal()">Voltar</button><button class="btn btn-gold" id="so-send" data-so="form-ok"></button></div>`);
  document.getElementById('so-share').addEventListener('input', e => { soForm.share = Math.min(soForm.max, Number(e.target.value)); soFormPaint(); });
  document.getElementById('so-price').addEventListener('input', e => { soForm.price = e.target.value; soFormPaint(); });
  soFormPaint();
}

function soFormPaint() {
  const f = soForm, $ = id => document.getElementById(id), sell = f.kind === 'sell', price = soParsePrice(f.price);
  const mine = (soData.mine.find(m => m.sym === f.sym) || { share: 0 }).share;
  $('so-share-v').textContent = soPct(f.share);
  if (sell) {
    const keep = Math.max(0, Math.round((mine - f.share) * 100) / 100);
    $('so-keep-w').style.width = keep + '%'; $('so-keep-w').style.display = keep < 0.01 ? 'none' : ''; $('so-sale-w').style.width = f.share + '%';
    $('so-keep-v').textContent = `Você fica com ${soPct(keep)}`; $('so-sale-v').textContent = `À venda ${soPct(f.share)}`;
    $('so-rule').textContent = keep < 0.01 ? 'Vendendo tudo, você deixa de ser sócio e para de receber desta empresa.' : `Você pode vender até ${soPct(f.max)}, de uma vez ou em partes.`;
  } else {
    $('so-rule').textContent = 'O valor fica reservado até o sócio responder e volta inteiro se ele recusar ou você cancelar. Enquanto isso, continua contando para as taxas.';
    $('so-caution').textContent = soCaution(f.sym, f.share, price);
  }
  $('so-price-v').textContent = price > 0 ? soPrice(price) : String(f.price).trim() && price !== 0 ? 'Digite só o valor, como 150.000' : '';
  $('so-pace').textContent = soBrl(soPace(f.sym, f.share));
  $('so-week').textContent = soWeekText(f.sym, f.share);
  $('so-days').textContent = soPayback(f.sym, f.share, price);
  const poor = !sell && price > soData.balance;
  $('so-send').disabled = !(price >= 0.01) || poor;
  $('so-send').textContent = poor ? 'Falta saldo' : sell ? 'Pôr à venda' : 'Enviar proposta';
}

// ── Ações ──
/** Envia uma ação, atualiza a tela e mostra o resultado. Erros aparecem onde a pessoa está. */
function soSend(key, btn, run, okText, tab) {
  return withActionLock('socios:' + key, async () => {
    setBtnBusy(btn, true);
    const inModal = document.getElementById('modal-bg').classList.contains('open');
    try {
      await run();
      if (inModal) closeModal();
      if (tab) soTab = tab;
      await soLoad();
      soPaint();
      soMsg(okText);
      document.getElementById('so-msg').scrollIntoView({ block: 'nearest' });
    } catch (e) {
      setBtnBusy(btn, false);
      // TypeError é a internet: o pedido pode ter chegado antes de a resposta se perder
      const text = e instanceof TypeError ? 'Sem resposta do servidor. Confira se já aconteceu antes de tentar de novo.' : e.message;
      if (inModal) document.getElementById('so-form-msg').innerHTML = `<div class="alert err" role="alert" style="margin:0">${escapeHtml(text)}</div>`;
      await soLoad(); // a oferta pode ter saído do ar
      if (!inModal) soMsg(text, 'err');
    }
  });
}

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-so]');
  if (!el || el.disabled || !CU) return;
  const { so: what, id, sym } = el.dataset, n = Number(id);
  if (what === 'profile') return openProfileModal(id);
  if (what === 'log-type') return soSetLog(el.dataset.type);
  if (what === 'log-row') return soOpenLog(id);
  if (what === 'state') return soChangeState(el.dataset.action, el);
  if (!soData) return;
  const nm = s => soCompany(s).name;
  switch (what) {
    case 'intro': soIntroSeen(true); return soPaint();
    case 'tab': soTab = el.dataset.tab; document.getElementById('so-msg').innerHTML = ''; return soPaint();
    case 'buy': return soOpenBuy(n);
    case 'accept': return soOpenAccept(n);
    case 'sell': return soOpenForm('sell', sym);
    case 'propose': return soOpenForm('propose', sym, id, Number(el.dataset.share), Number(el.dataset.price));
    case 'buy-ok': { const o = soData.offers.find(x => x.id === n); return soSend(what + id, el, () => POST(`socios/offers/${n}/buy`), o ? `Pronto! Você agora é sócio da ${nm(o.sym)}.` : 'Pronto!', 'fatias'); }
    case 'accept-ok': { const p = soData.received.find(x => x.id === n); return soSend(what + id, el, () => POST(`socios/proposals/${n}/accept`), p ? `Vendido! ${soPrice(p.price)} caiu no seu saldo.` : 'Vendido!'); }
    case 'refuse': return soSend(what + id, el, () => POST(`socios/proposals/${n}/refuse`), 'Proposta recusada. O valor voltou para quem ofereceu.');
    case 'proposal-cancel': return soSend(what + id, el, () => POST(`socios/proposals/${n}/cancel`), 'Proposta cancelada. O valor voltou para o seu saldo.');
    case 'offer-cancel': return soSend(what + id, el, () => DEL(`socios/offers/${n}`), 'Oferta cancelada. A fatia continua sua.');
    case 'form-ok': {
      const f = soForm, body = { sym: f.sym, share: f.share, price: soParsePrice(f.price) };
      return f.kind === 'sell'
        ? soSend(what, el, () => POST('socios/offers', body), 'Fatia à venda. Você recebe um aviso quando alguém comprar.', 'fatias')
        : soSend(what, el, () => POST('socios/proposals', { ...body, sellerId: f.sellerId }), 'Proposta enviada. O valor ficou reservado.', 'propostas');
    }
  }
});

// ── Perfil ──
/** "Sócio de": visível para todos, sem mostrar quanto rende. */
function soProfileHtml(slices, empty) {
  if (!slices || !slices.length) return empty ? `<p class="so-dim" style="font-size:12px">${empty}</p>` : '';
  return soBars(slices, false);
}

// ── Registro na Admin ──
let soLogType = 'all', soLogRows = [], soLogId = null;
const SO_KIND = {
  offer: 'Oferta publicada', offer_cancelled: 'Oferta retirada', sale: 'Venda concluída', proposal: 'Proposta enviada',
  proposal_refused: 'Proposta recusada', proposal_cancelled: 'Proposta cancelada', blocked: 'Tentativa bloqueada',
  admin_owners: 'Sócios alterados pela Admin', admin_mode: 'Aba aberta ou pausada', payout: 'Repasse pago',
};
const SO_STATUS = { ok: ['Confere', 'so-green'], review: ['Revisar', 'so-gold'], blocked: ['Bloqueada', 'so-red'] };
const SO_FILTERS = [['all', 'Tudo'], ['sale', 'Vendas'], ['offer', 'Ofertas'], ['proposal', 'Propostas'], ['payout', 'Repasses'], ['blocked', 'Bloqueadas'], ['review', 'Para revisar']];

// ── Abrir e pausar, na Admin ──
const SO_MODES = {
  team: ['Só a equipe vê a aba', 'Moderador, Admin e Dev podem negociar entre si para testar. O que for negociado já vale.'],
  open: ['Aberta para todos', 'Todos os jogadores veem a aba e negociam fatias.'],
  paused: ['Negociações pausadas', 'Todos veem a aba, mas ninguém negocia. Cancelar e recusar continuam valendo, e as fatias continuam rendendo.'],
};
const SO_ASK = {
  open: 'Abrir as negociações de fatias para todos os jogadores?\n\nO botão Sócios aparece no menu de todo mundo em alguns segundos.',
  pause: 'Pausar as negociações de fatias?\n\nNinguém compra, vende ou propõe até você abrir de novo.',
  refund: 'Devolver tudo o que está em aberto?\n\nAs ofertas saem do ar e o dinheiro das propostas volta para quem fez. As fatias já vendidas não mudam.',
};

function soPaintState(s) {
  const [title, text] = SO_MODES[s.mode] || SO_MODES.team, pending = s.offers + s.proposals;
  const btn = (action, cls, label, off) => `<button class="btn ${cls}" data-so="state" data-action="${action}" ${off ? 'disabled' : ''}>${label}</button>`;
  const btns = !canAccessFullAdmin() ? '' : s.mode === 'open' ? btn('pause', 'btn-r', 'Pausar negociações')
    : btn('open', 'btn-gold', s.mode === 'team' ? 'Abrir para todos' : 'Abrir de novo', s.opensAt) + (pending ? btn('refund', 'btn-dark', 'Devolver tudo') : '');
  document.getElementById('so-state').innerHTML = `<div class="trade-info-box so-card" style="margin-bottom:16px">
      <div><b class="${s.mode === 'open' ? 'so-green' : 'so-gold'}" style="font-size:14px">${title}</b><p class="so-dim" style="font-size:12px;margin-top:4px">${text}</p>
        <p class="so-dim" style="font-size:12px;margin-top:4px">Em aberto agora: ${s.offers} ${s.offers === 1 ? 'oferta' : 'ofertas'} e ${s.proposals} ${s.proposals === 1 ? 'proposta' : 'propostas'}.${s.opensAt ? ` Dá para abrir e negociar a partir das ${soHour(s.opensAt)}: até lá, a versão antiga do site ainda pode estar ligada.` : ''}</p></div>
      ${btns ? `<div class="btns-row">${btns}</div>` : ''}</div>`;
}

function soChangeState(action, btn) {
  if (!confirm(SO_ASK[action])) return;
  return withActionLock('socios:state', async () => {
    setBtnBusy(btn, true);
    try {
      await POST('socios/state', { action });
      showMsg('so-state-msg', { open: 'Pronto! Todos os jogadores já podem negociar.', pause: 'Pronto! Negociações pausadas.', refund: 'Pronto! Ofertas fora do ar e dinheiro devolvido.' }[action], 'ok');
    } catch (e) { showMsg('so-state-msg', escapeHtml(e.message), 'err'); }
    await Promise.all([loadSociosLog(), loadMarketState()]);
  });
}

function soSetLog(type) { soLogType = type; soLogId = null; loadSociosLog(); }

async function loadSociosLog() {
  const type = soLogType;
  document.getElementById('so-log-filters').innerHTML = SO_FILTERS.map(([k, t]) =>
    `<button class="btn btn-sm ${k === type ? 'btn-gold' : 'btn-ghost'}" data-so="log-type" data-type="${k}">${t}</button>`).join('');
  document.getElementById('so-log-csv').href = '/api/socios/log.csv?type=' + type;
  try {
    const { rows, summary } = await GET('socios/log?type=' + type);
    if (type !== soLogType) return;
    soLogRows = rows;
    soPaintState(summary);
    document.getElementById('so-log-stats').innerHTML = [['Vendas hoje', summary.salesToday, ''], ['Valor negociado hoje', 'R$' + fmtN(summary.volumeToday), ''], ['Reservado', 'R$' + fmtN(summary.reserved), ''], ['Para revisar (7 dias)', summary.review, 'gold']]
      .map(([l, v, c]) => `<div class="stat"><div class="stat-label">${l}</div><div class="stat-val ${c}">${v}</div></div>`).join('');
    soPaintLog();
  } catch (e) { document.getElementById('so-log-list').innerHTML = `<p class="page-hint">${escapeHtml(e.message)}</p>`; }
}

/** Quem → para quem. Numa proposta, quem age é o comprador. */
const soWho = r => (r.kind.startsWith('proposal') ? [r.buyer, r.seller] : [r.seller, r.buyer]).filter(Boolean).map(escapeHtml).join(' → ') || '—';

function soPaintLog() {
  const list = document.getElementById('so-log-list');
  if (!soLogRows.length) { list.innerHTML = '<p class="page-hint">Nenhum registro.</p>'; document.getElementById('so-log-side').innerHTML = ''; return; }
  const top = list.scrollTop;
  const cell = r => ({ when: fmtDateTimeBR(r.ts).replace(',', ''), what: SO_KIND[r.kind] || escapeHtml(r.kind), st: SO_STATUS[r.status] || SO_STATUS.ok,
    pct: r.share == null ? '—' : soPct(r.share), val: r.price == null ? '—' : soBrl(r.price), sym: r.sym ? `<span class="sym-tag">${escapeHtml(r.sym)}</span>` : '—' });
  list.innerHTML = `<table class="mkt-table so-only-d"><thead><tr><th>Data e hora</th><th>O que aconteceu</th><th>Empresa</th><th>Fatia</th><th>Valor</th><th>Quem</th><th>Conferência</th></tr></thead><tbody>
      ${soLogRows.map(r => { const c = cell(r); return `<tr class="${String(r.id) === String(soLogId) ? 'so-on' : ''}"><td class="mono so-dim" style="white-space:nowrap;font-size:11px">${c.when}</td><td><button type="button" class="so-link" data-so="log-row" data-id="${r.id}">${c.what}</button></td><td>${c.sym}</td><td class="mono">${c.pct}</td><td class="mono" style="white-space:nowrap">${c.val}</td><td>${soWho(r)}</td><td class="${c.st[1]}" style="font-weight:600">${c.st[0]}</td></tr>`; }).join('')}</tbody></table>
    <div class="so-only-m so-card">${soLogRows.map(r => { const c = cell(r); return `<button type="button" class="so-logrow" data-so="log-row" data-id="${r.id}"><span><b>${c.what}</b><b class="${c.st[1]}" style="font-size:12px">${c.st[0]}</b></span><span><span>${c.sym} <span class="mono" style="font-size:12px">${c.pct}</span></span><span class="mono">${c.val}</span></span><span class="so-dim" style="font-size:12px"><span class="so-cut">${soWho(r)}</span><span class="mono" style="white-space:nowrap">${c.when}</span></span></button>`; }).join('')}</div>`;
  list.scrollTop = top;
  const sel = soLogRows.find(r => String(r.id) === String(soLogId)) || soLogRows[0];
  document.getElementById('so-log-side').innerHTML = `<div class="card-title" style="margin:0">${SO_KIND[sel.kind] || escapeHtml(sel.kind)}</div>${soLogDetail(sel)}`;
}

function soLogDetail(r) {
  return `<div class="mono so-dim" style="font-size:11px">Registro nº ${escapeHtml(r.id)} · ${fmtDateTimeBR(r.ts)}</div>
    <p style="font-size:13px;line-height:1.5;overflow-wrap:anywhere">${escapeHtml(r.note)}</p>
    ${r.lines.length ? `<div class="trade-info-box so-card" style="gap:8px">${r.lines.map(l => `<div><div class="so-dim so-small">${escapeHtml(l[0])}</div><div class="mono" style="font-size:12px">${l[1] === null ? '' : escapeHtml(l[1]) + ' → '}<span class="so-gold">${escapeHtml(l[2])}</span></div></div>`).join('')}</div>` : ''}
    ${r.checks.length ? `<div>${r.checks.map(c => `<div class="tib-row" style="gap:10px"><span>${escapeHtml(c[0])}</span><span class="${c[1] ? 'so-green' : 'so-red'}" style="font-weight:600;white-space:nowrap">${c[1] ? '✓ Sim' : '✕ Não'}</span></div>`).join('')}</div>` : ''}`;
}

function soOpenLog(id) {
  soLogId = id;
  const r = soLogRows.find(x => String(x.id) === String(id));
  soPaintLog();
  if (r && window.innerWidth <= 900) soModal(`<h2>${SO_KIND[r.kind] || escapeHtml(r.kind)}</h2>${soLogDetail(r)}<button class="btn btn-ghost" onclick="closeModal()">Fechar</button>`);
}
