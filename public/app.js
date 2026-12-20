import { renderMarkdown, esc } from './markdown.js';
import { SHAPES, COLORS, EYES, isAvatar, parseAvatar, avatarString, randomAvatar, avatarSvg } from './avatars.js';

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};

const S = {
  bots: [],
  groups: [],
  status: { busy: {}, waiting: {}, pendingPermissions: [] },
  usage: null,
  current: localStorage.getItem('claudebot.current') || null,
  messages: [],
  nodes: new Map(), // id messaggio -> elemento
  connected: false,
  remote: false, // pagina aperta dal telefono (attraverso l'accesso remoto)
};

// Schermo stretto (telefono): una vista alla volta, l'elenco dei bot oppure la chat.
const phoneLayout = window.matchMedia('(max-width: 640px)');
// Tastiera touch: Invio va a capo, si manda con il pulsante.
const touchInput = window.matchMedia('(pointer: coarse)');


const TOOL_LABELS = {
  Bash: 'Terminale', PowerShell: 'PowerShell', Read: 'Legge', Write: 'Scrive', Edit: 'Modifica', MultiEdit: 'Modifica',
  NotebookEdit: 'Notebook', Glob: 'Cerca file', Grep: 'Cerca testo', WebFetch: 'Apre pagina', WebSearch: 'Cerca sul web',
  Task: 'Sotto-agente', Agent: 'Sotto-agente', TodoWrite: 'Piano', ExitPlanMode: 'Piano pronto',
  mcp__team__assign_task: 'Assegna compito', mcp__team__wait_for_tasks: 'Attende i risultati',
  mcp__team__list_team: 'Guarda il team', mcp__team__task_status: 'Controlla i compiti',
};
const EFFORTS = [
  ['low', 'Basso', 'Risposte rapide, ragiona poco'],
  ['medium', 'Medio', 'Equilibrio tra velocità e cura'],
  ['high', 'Alto', 'Ragiona a fondo: consigliato per il codice'],
  ['xhigh', 'Molto alto', 'Per compiti lunghi e complessi'],
  ['max', 'Massimo', 'Il più accurato: più lento, consuma di più'],
  ['', 'Predefinito', 'Lascia decidere a Claude Code'],
];

const toolLabel = (name) => TOOL_LABELS[name] || name.replace(/^mcp__([^_]+)__/, '$1 · ');

const PERM_HELP = {
  ask: { text: 'Ti chiede conferma in chat prima di modificare file o eseguire comandi.', warn: false },
  edits: { text: 'Modifica i file da solo; chiede conferma solo per i comandi nel terminale.', warn: false },
  full: { text: 'Fa tutto senza chiedere, comandi compresi. Usala solo su cartelle di cui hai una copia (es. una repo git).', warn: true },
};

// ------------------------------------------------------------------ API

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && S.remote) location.reload(); // telefono scollegato: torna la pagina del codice
  if (!res.ok) throw new Error(data.error || `Errore ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ utilità

const isGroup = (id) => S.groups.some((g) => g.id === id);
const entity = (id) => S.bots.find((b) => b.id === id) || S.groups.find((g) => g.id === id);
const folderName = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

function avatar(icon, cls = '') {
  const a = el('div', `avatar ${cls}`);
  if (!icon || isAvatar(icon)) {
    a.classList.add('shape');
    a.innerHTML = avatarSvg(icon || 'avatar:circle:f4f4f5:dots');
  } else if (icon.startsWith('data:image/')) {
    const img = el('img');
    img.src = icon;
    img.alt = '';
    a.append(img);
  } else a.textContent = icon;
  return a;
}

function fmtDuration(ms) {
  if (!ms) return '';
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

function nearBottom() {
  const m = $('#messages');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 120;
}
function scrollBottom(force) {
  const m = $('#messages');
  if (force || nearBottom()) requestAnimationFrame(() => (m.scrollTop = m.scrollHeight));
}

// ------------------------------------------------------------------ barra laterale

function renderSidebar() {
  const botList = $('#botList');
  const groupList = $('#groupList');
  botList.replaceChildren();
  groupList.replaceChildren();

  if (!S.bots.length) botList.append(el('li', 'empty-list', 'Nessun bot: creane uno.'));
  for (const b of S.bots) botList.append(navItem(b, b.description || folderName(b.cwd)));

  $('#groupLabel').hidden = !S.groups.length;
  for (const g of S.groups) {
    const names = g.memberIds.map((id) => S.bots.find((b) => b.id === id)?.name).filter(Boolean);
    groupList.append(navItem(g, `${names.length} bot · ${g.coordinatorName || 'Coordinatore'}`));
  }
}

function navItem(item, sub) {
  const li = el('li', `nav-item${item.id === S.current ? ' active' : ''}`);
  li.append(avatar(item.icon));
  const t = el('div', 'nav-text');
  t.append(el('div', 'nav-name'), el('div', 'nav-sub'));
  t.firstChild.textContent = item.name;
  t.lastChild.textContent = sub;
  li.append(t);
  const waiting = S.status.waiting[item.id];
  if (waiting) li.append(el('span', 'nav-badge', String(waiting)));
  else if (S.status.busy[item.id]) li.append(el('span', 'busy-dot'));
  li.title = item.description || item.name;
  li.onclick = () => openChat(item.id);
  return li;
}

// ------------------------------------------------------------------ chat

async function selectChat(id) {
  S.current = id;
  if (id) localStorage.setItem('claudebot.current', id);
  else localStorage.removeItem('claudebot.current');
  renderSidebar();
  renderHeader();
  S.messages = [];
  S.nodes.clear();
  $('#thread').replaceChildren();
  if (!id) return renderWelcome();
  try {
    const msgs = await api('GET', `/api/chats/${id}/messages`);
    if (S.current !== id) return;
    S.messages = msgs;
    renderThread();
    scrollBottom(true);
    if (!phoneLayout.matches) $('#input').focus();
  } catch (e) {
    console.error(e);
  }
}

// ------------------------------------------------------------------ navigazione sul telefono

let chatInHistory = false; // la chat aperta ha una voce nella cronologia (il tasto Indietro del telefono torna all'elenco)

/** Apre una chat; sul telefono passa dalla vista elenco alla vista chat. */
function openChat(id) {
  if (id !== S.current) selectChat(id);
  showChatView();
}

function showChatView() {
  if (!phoneLayout.matches || !S.current) return;
  const app = $('.app');
  if (!app.classList.contains('in-chat')) {
    app.classList.add('in-chat');
    if (!chatInHistory) {
      history.pushState({ claudebotChat: true }, '');
      chatInHistory = true;
    }
  }
  scrollBottom(true);
}

function showListView() {
  $('.app').classList.remove('in-chat');
  $('#effortMenu').hidden = true;
  renderSidebar();
}

$('#backBtn').onclick = () => {
  if (chatInHistory) history.back(); // popstate riporta all'elenco
  else showListView();
};
window.addEventListener('popstate', () => {
  chatInHistory = false;
  if ($('.app').classList.contains('in-chat')) showListView();
});
// girando il telefono o allargando la finestra si esce dalla vista a schermo singolo
phoneLayout.addEventListener('change', () => {
  if (!phoneLayout.matches) $('.app').classList.remove('in-chat');
});

function renderWelcome() {
  const main = $('#main');
  main.classList.remove('empty');
  $('#chatHeader').hidden = true;
  $('#composerWrap').hidden = true;
  $('#hero').replaceChildren();
  const w = el(
    'div',
    'welcome',
    `<div><div class="brand-mark"><svg class="face" viewBox="0 0 100 100"><rect x="6" y="6" width="88" height="88" rx="32" fill="#f4f4f5"/><circle cx="36" cy="48" r="7" fill="#0b0b0c"/><circle cx="64" cy="48" r="7" fill="#0b0b0c"/></svg></div>
      <h1>Benvenuto in ClaudeBot</h1>
      <p>Crea dei bot Claude, dai a ciascuno una cartella o una repository e falli lavorare in parallelo. Riuniscili in un gruppo per farli guidare da un coordinatore.</p>
      <div class="actions"></div></div>`,
  );
  const a = $('.actions', w);
  const b1 = el('button', 'pill-btn primary', '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>Crea un bot');
  b1.onclick = () => openBotDialog();
  a.append(b1);
  if (!S.remote) {
    const b3 = el('button', 'pill-btn', '<svg viewBox="0 0 24 24"><rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/></svg>Usa dal telefono');
    b3.onclick = () => openPhoneDialog();
    a.append(b3);
  }
  if (S.bots.length) {
    const b2 = el('button', 'pill-btn', 'Crea un gruppo');
    b2.onclick = () => openGroupDialog();
    a.append(b2);
  }
  $('#thread').replaceChildren(w);
}

function renderHeader() {
  const item = entity(S.current);
  if (!item) return;
  $('#chatHeader').hidden = false;
  $('#composerWrap').hidden = false;
  $('#hAvatar').replaceWith(Object.assign(avatar(item.icon), { id: 'hAvatar' }));
  const group = isGroup(item.id);
  $('#hName').innerHTML = `${esc(item.name)}${group ? ' <span class="tag">Gruppo</span>' : ''}`;
  const parts = [];
  if (group) {
    const names = item.memberIds.map((id) => S.bots.find((b) => b.id === id)?.name).filter(Boolean);
    parts.push(`${item.coordinatorName || 'Coordinatore'} → ${names.join(', ')}`);
  } else if (item.description) parts.push(item.description);
  parts.push(item.cwd);
  $('#hSub').textContent = parts.join('  ·  ');
  $('#hSub').title = item.cwd;
  requestAnimationFrame(autoGrow);
  renderEffort();
  $('#input').placeholder = group ? `Scrivi al coordinatore di ${item.name}…` : `Scrivi a ${item.name}…`;
  updateBusyUi();
}

function renderHero() {
  const item = entity(S.current);
  const hero = $('#hero');
  hero.replaceChildren();
  if (!item) return;
  const group = isGroup(item.id);
  hero.append(avatar(item.icon));
  const h1 = el('h1');
  h1.textContent = item.name;
  hero.append(h1);
  if (item.description) {
    const p = el('p');
    p.textContent = item.description;
    hero.append(p);
  }
  const f = el('div', 'hero-folder');
  f.textContent = item.cwd;
  hero.append(f);
  const chips = el('div', 'chips');
  const ideas = group
    ? ['Analizza il progetto e dividi il lavoro tra il team', 'Fai rivedere il codice e correggere i bug trovati', 'Aggiungi i test che mancano']
    : ['Spiegami com\'è fatto questo progetto', 'Trova e correggi i bug più evidenti', 'Scrivi un README per la cartella'];
  for (const idea of ideas) {
    const c = el('button', 'chip');
    c.type = 'button';
    c.textContent = idea;
    c.onclick = () => {
      $('#input').value = idea;
      autoGrow();
      $('#input').focus();
    };
    chips.append(c);
  }
  hero.append(chips);
}

function renderThread() {
  const thread = $('#thread');
  thread.replaceChildren();
  S.nodes.clear();
  for (const m of S.messages) {
    const n = renderMessage(m);
    n.style.animation = 'none';
    thread.append(n);
  }
  updateEmpty();
  updateTyping();
}

function updateEmpty() {
  const empty = !!S.current && S.messages.length === 0;
  $('#main').classList.toggle('empty', empty);
  if (empty) renderHero();
  else $('#hero').replaceChildren();
}

function renderMessage(m) {
  let node;
  switch (m.role) {
    case 'user': {
      node = el('div', `msg user${m.from ? ' from-coord' : ''}`);
      if (m.from) {
        const l = el('div', 'from-label', '<svg viewBox="0 0 24 24" style="width:13px;height:13px"><path d="M4 12h12M12 6l6 6-6 6"/></svg>');
        l.append(document.createTextNode(`da ${m.from}`));
        node.append(l);
      }
      const b = el('div', 'bubble');
      b.textContent = m.text;
      node.append(b);
      break;
    }
    case 'assistant': {
      node = el('div', 'msg assistant');
      const md = el('div', `md${m.streaming ? ' cursor' : ''}`, renderMarkdown(m.text));
      node.append(md);
      if (m.meta?.duration) node.append(el('div', 'meta', esc(fmtDuration(m.meta.duration))));
      break;
    }
    case 'tool': {
      node = el('div', 'msg tool');
      const line = el('div', 'tool-line', toolIcon(m.tool));
      const n = el('span', 'tool-name');
      n.textContent = toolLabel(m.tool);
      line.append(n);
      if (m.summary) {
        const s = el('span', 'tool-sum');
        s.textContent = m.summary;
        line.append(s);
      }
      line.title = `${m.tool}${m.summary ? `\n${m.summary}` : ''}`;
      node.append(line);
      break;
    }
    case 'permission':
      node = renderPermission(m);
      break;
    case 'task':
      node = renderTask(m);
      break;
    case 'error': {
      node = el('div', 'msg error');
      const e = el('div', 'err');
      e.textContent = m.text;
      node.append(e);
      break;
    }
    default: {
      node = el('div', 'msg system');
      const s = el('span');
      s.textContent = m.text;
      node.append(s);
    }
  }
  node.dataset.id = m.id;
  S.nodes.set(m.id, node);
  return node;
}

function toolIcon(name) {
  if (name === 'Bash' || name === 'PowerShell') return '<svg viewBox="0 0 24 24"><path d="M5 7l5 5-5 5M12 17h7"/></svg>';
  if (/Edit|Write/.test(name)) return '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg>';
  if (/Read/.test(name)) return '<svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6zM14 3v5h5"/></svg>';
  if (/Glob|Grep|Search/.test(name)) return '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>';
  if (/team/.test(name)) return '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3"/><path d="M3 19c.6-3 3-5 6-5s5.4 2 6 5M16 11l3 3-3 3"/></svg>';
  return '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>';
}

function renderPermission(m) {
  const live = m.status === 'pending' && S.status.pendingPermissions.includes(m.id);
  const node = el('div', `msg card permission${live ? ' pending' : ''}`);
  const head = el('div', 'card-head', '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>');
  const title = el('div', 'card-title');
  title.innerHTML = `<b>${esc(m.who || 'Il bot')}</b> vuole usare <b>${esc(toolLabel(m.tool))}</b>`;
  head.append(title);
  const chip =
    m.status === 'allowed'
      ? el('span', 'status-chip ok', 'Consentito')
      : m.status === 'denied'
        ? el('span', 'status-chip no', 'Negato')
        : live
          ? el('span', 'status-chip run', 'In attesa')
          : el('span', 'status-chip', 'Scaduto');
  head.append(chip);
  node.append(head);
  if (m.summary) {
    const c = el('div', 'card-code');
    c.textContent = m.summary;
    node.append(c);
  }
  if (m.reason) {
    const r = el('div', 'meta');
    r.textContent = m.reason;
    node.append(r);
  }
  if (m.details) {
    const d = el('details', '', '<summary>Dettagli</summary>');
    const pre = el('pre');
    pre.textContent = m.details;
    d.append(pre);
    node.append(d);
  }
  if (live) {
    const actions = el('div', 'card-actions');
    const yes = el('button', 'pill-btn primary small', 'Consenti');
    const no = el('button', 'pill-btn small', 'Nega');
    yes.onclick = () => answer(true);
    no.onclick = () => answer(false);
    function answer(allow) {
      yes.disabled = no.disabled = true;
      api('POST', `/api/permissions/${m.id}`, { allow }).catch(console.error);
    }
    actions.append(yes, no);
    node.append(actions);
  }
  return node;
}

function renderTask(m) {
  const node = el('div', 'msg card task');
  const bot = S.bots.find((b) => b.id === m.botId);
  const head = el('div', 'card-head');
  head.append(avatar(bot?.icon));
  const title = el('div', 'card-title');
  title.innerHTML = `Compito per <b>${esc(m.botName)}</b>`;
  head.append(title);
  const chip =
    m.status === 'running'
      ? el('span', 'status-chip run', '<span class="spinner"></span>Al lavoro')
      : m.status === 'done'
        ? el('span', 'status-chip ok', 'Completato')
        : el('span', 'status-chip no', esc(m.status));
  head.append(chip);
  node.append(head);
  const t = el('div', 'task-text');
  t.textContent = m.task;
  t.onclick = () => t.classList.toggle('open');
  node.append(t);
  if (m.result && m.status !== 'running') {
    const r = el('div', 'task-result md', renderMarkdown(m.result));
    r.title = 'Clicca per espandere';
    r.onclick = () => r.classList.toggle('open');
    node.append(r);
  }
  if (bot) {
    const go = el('button', 'link-btn', `Apri la chat di ${esc(bot.name)} →`);
    go.onclick = () => openChat(bot.id);
    node.append(go);
  }
  return node;
}

// streaming: aggiorna il testo al massimo una volta per frame
const pendingRender = new Set();
function scheduleRender(id) {
  if (pendingRender.has(id)) return;
  pendingRender.add(id);
  requestAnimationFrame(() => {
    pendingRender.delete(id);
    const m = S.messages.find((x) => x.id === id);
    const node = S.nodes.get(id);
    if (!m || !node) return;
    const stick = nearBottom();
    const md = $('.md', node);
    if (md) md.innerHTML = renderMarkdown(m.text);
    if (stick) scrollBottom(true);
  });
}

function replaceNode(m) {
  const old = S.nodes.get(m.id);
  const fresh = renderMessage(m);
  if (old) old.replaceWith(fresh);
  else $('#thread').append(fresh);
}

function updateTyping() {
  const thread = $('#thread');
  let t = $('#typing');
  const last = S.messages[S.messages.length - 1];
  const show = S.current && S.status.busy[S.current] && !(last?.role === 'assistant' && last.streaming) && !S.status.waiting[S.current];
  if (show) {
    if (!t) t = el('div', 'typing', '<span></span><span></span><span></span>');
    t.id = 'typing';
    thread.append(t);
  } else t?.remove();
}

function updateBusyUi() {
  const busy = !!S.status.busy[S.current];
  $('#stopBtn').hidden = !busy;
  const hint = $('#composerHint');
  if (S.status.waiting[S.current]) hint.textContent = 'In attesa del tuo permesso qui sopra.';
  else if (busy) hint.textContent = 'Sta lavorando… puoi scrivere: il messaggio va in coda.';
  else hint.textContent = touchInput.matches ? '' : 'Invio per mandare · Maiusc+Invio per andare a capo';
  updateTyping();
}

// Nel titolo della scheda (e del telefono) il numero di permessi in attesa.
function updateTitle() {
  const n = Object.values(S.status.waiting || {}).reduce((a, b) => a + b, 0);
  document.title = n ? `(${n}) ClaudeBot` : 'ClaudeBot';
}

// ------------------------------------------------------------------ WebSocket

let socket = null;
let retryTimer = null;
function connect() {
  clearTimeout(retryTimer);
  const ws = (socket = new WebSocket(`ws://${location.host}/ws`));
  ws.onopen = () => {
    S.connected = true;
    $('#conn').classList.add('ok');
    $('.conn-text').textContent = S.remote ? 'Collegato al computer' : 'Connesso';
  };
  ws.onclose = (ev) => {
    if (socket !== ws) return;
    S.connected = false;
    // telefono scollegato dal computer (codice cambiato o accesso disattivato)
    if (ev.code === 4001) return location.reload();
    $('#conn').classList.remove('ok');
    $('.conn-text').textContent = S.remote ? 'Computer non raggiungibile… riprovo' : 'Riconnessione…';
    retryTimer = setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => handleEvent(JSON.parse(ev.data));
}
// Il telefono chiude le connessioni delle app in secondo piano: quando torni, si ricollega subito.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) connect();
});

// Notifiche di sistema quando un bot finisce o chiede un permesso mentre guardi altro.
function maybeNotify(e) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const m = e.message;
  const away = document.hidden || !document.hasFocus() || e.chatId !== S.current;
  if (!m || !away) return;
  const item = entity(e.chatId);
  if (!item) return;
  let title;
  let body;
  if (e.type === 'message_update' && m.role === 'assistant' && m.meta) {
    title = `${item.name} ha finito`;
    body = m.text;
  } else if (e.type === 'message' && m.role === 'permission') {
    title = `${item.name} chiede il permesso`;
    body = `${toolLabel(m.tool)}${m.summary ? `: ${m.summary}` : ''}`;
  } else return;
  const n = new Notification(title, { body: String(body || '').replace(/[*`#>_]/g, '').slice(0, 180), silent: false, tag: `${e.chatId}-${m.id}` });
  n.onclick = () => {
    window.focus();
    openChat(e.chatId);
    n.close();
  };
}

let firstState = true;
function handleEvent(e) {
  if (e.type === 'message' || e.type === 'message_update') maybeNotify(e);
  switch (e.type) {
    case 'state': {
      S.bots = e.state.bots;
      S.groups = e.state.groups;
      S.status = e.state.status;
      const lost = S.current && !entity(S.current);
      renderSidebar();
      updateTitle();
      if (firstState || lost) {
        firstState = false;
        if (lost) showListView();
        selectChat((!lost && S.current) || S.bots[0]?.id || S.groups[0]?.id || null);
      } else if (S.current) {
        renderHeader();
        if (!S.messages.length) renderHero();
        // dopo una riconnessione (es. il telefono era in standby) ricarica i messaggi se sono cambiati
        const id = S.current;
        api('GET', `/api/chats/${id}/messages`).then((msgs) => {
          if (S.current === id && JSON.stringify(msgs) !== JSON.stringify(S.messages)) {
            const stick = nearBottom();
            S.messages = msgs;
            renderThread();
            if (stick) scrollBottom(true);
          }
        }).catch(() => {});
      } else renderWelcome();
      break;
    }
    case 'status': {
      const prevPending = S.status.pendingPermissions || [];
      S.status = { busy: e.busy, waiting: e.waiting, pendingPermissions: e.pendingPermissions };
      renderSidebar();
      updateTitle();
      if (S.current) updateBusyUi();
      // le richieste di permesso scadute o risposte cambiano aspetto
      for (const id of prevPending) {
        if (!e.pendingPermissions.includes(id)) {
          const m = S.messages.find((x) => x.id === id);
          if (m) replaceNode(m);
        }
      }
      break;
    }
    case 'message': {
      if (e.chatId !== S.current) return;
      const stick = nearBottom() || e.message.role === 'user';
      S.messages.push(e.message);
      $('#typing')?.remove();
      $('#thread').append(renderMessage(e.message));
      updateEmpty();
      updateTyping();
      if (stick) scrollBottom(true);
      break;
    }
    case 'message_update': {
      if (e.chatId !== S.current) return;
      const i = S.messages.findIndex((x) => x.id === e.message.id);
      if (i >= 0) S.messages[i] = e.message;
      else S.messages.push(e.message);
      const stick = nearBottom();
      replaceNode(e.message);
      updateTyping();
      if (stick) scrollBottom(true);
      break;
    }
    case 'delta': {
      if (e.chatId !== S.current) return;
      const m = S.messages.find((x) => x.id === e.id);
      if (!m) return;
      m.text += e.text;
      scheduleRender(m.id);
      break;
    }
    case 'usage': {
      S.usage = e.usage;
      renderUsage();
      break;
    }
    case 'chat_cleared': {
      if (e.chatId !== S.current) return;
      S.messages = [];
      renderThread();
      break;
    }
    case 'remote_clients': {
      phone.clients = e.count;
      renderPhoneClients();
      break;
    }
  }
}

// ------------------------------------------------------------------ composer

const input = $('#input');
function autoGrow() {
  input.style.height = 'auto';
  if (input.scrollHeight) input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
  $('#sendBtn').disabled = !input.value.trim();
}
input.addEventListener('input', autoGrow);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchInput.matches) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || !S.current) return;
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  input.value = '';
  autoGrow();
  try {
    await api('POST', `/api/chats/${S.current}/messages`, { text });
  } catch (err) {
    input.value = text;
    autoGrow();
    alertInline(err.message);
  }
});
$('#stopBtn').onclick = () => S.current && api('POST', `/api/chats/${S.current}/stop`).catch(console.error);

function alertInline(text) {
  const m = { id: `local_${Date.now()}`, role: 'error', text };
  $('#thread').append(renderMessage(m));
  scrollBottom(true);
}

// copia dei blocchi di codice
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.copy');
  if (!btn) return;
  const code = btn.closest('.code')?.querySelector('code')?.textContent || '';
  copyText(code).then(() => {
    btn.textContent = 'Copiato';
    setTimeout(() => (btn.textContent = 'Copia'), 1200);
  });
});

// Sul telefono la pagina è in http (non "sicura"): lì navigator.clipboard non esiste e si usa il metodo vecchio.
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const t = el('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    ok ? resolve() : reject(new Error('Copia non riuscita'));
  });
}

// ------------------------------------------------------------------ azioni intestazione

$('#editBtn').onclick = () => {
  const item = entity(S.current);
  if (!item) return;
  isGroup(item.id) ? openGroupDialog(item) : openBotDialog(item);
};

$('#resetBtn').onclick = async () => {
  const item = entity(S.current);
  if (!item) return;
  if (await confirmBox('Nuova conversazione', `La cronologia di "${item.name}" verrà cancellata e il bot ripartirà da zero. I file nella cartella non vengono toccati.`, 'Ricomincia'))
    api('POST', `/api/chats/${item.id}/reset`).catch((e) => alertInline(e.message));
};

$('#deleteBtn').onclick = async () => {
  const item = entity(S.current);
  if (!item) return;
  const group = isGroup(item.id);
  const ok = await confirmBox(
    group ? 'Elimina gruppo' : 'Elimina bot',
    group
      ? `Il gruppo "${item.name}" e la sua chat verranno eliminati. I bot membri restano.`
      : `"${item.name}" e la sua chat verranno eliminati. I file nella cartella non vengono toccati.`,
    'Elimina',
  );
  if (!ok) return;
  await api('DELETE', `/api/${group ? 'groups' : 'bots'}/${item.id}`).catch((e) => alertInline(e.message));
};

function confirmBox(title, text, yesLabel = 'Conferma') {
  const d = $('#confirmDialog');
  $('#confirmTitle').textContent = title;
  $('#confirmText').textContent = text;
  $('#confirmYes').textContent = yesLabel;
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true }));
}

// ------------------------------------------------------------------ icone

function setupIconPicker(previewSel, pickerSel) {
  const preview = $(previewSel);
  const picker = $(pickerSel);
  const state = { icon: randomAvatar(), parts: parseAvatar(randomAvatar()) };

  const show = () => {
    preview.replaceChildren(avatar(state.icon));
    for (const b of picker.querySelectorAll('[data-kind]')) b.classList.toggle('on', state.parts[b.dataset.kind] === b.dataset.value && isAvatar(state.icon));
    // le anteprime di forme e occhi seguono le altre scelte
    for (const b of picker.querySelectorAll('[data-kind="shape"]')) b.innerHTML = avatarSvg(avatarString({ ...state.parts, shape: b.dataset.value }));
    for (const b of picker.querySelectorAll('[data-kind="eyes"]')) b.innerHTML = avatarSvg(avatarString({ ...state.parts, eyes: b.dataset.value }));
  };
  const choose = (kind, value) => {
    state.parts = { ...state.parts, [kind]: value };
    state.icon = avatarString(state.parts);
    show();
  };

  const row = (label, kind, values, render) => {
    const r = el('div', 'ap-row');
    r.append(el('span', 'ap-label', label));
    const opts = el('div', 'ap-opts');
    for (const [value, title] of values) {
      const b = el('button', `ap-opt ${kind}`);
      b.type = 'button';
      b.title = title;
      b.dataset.kind = kind;
      b.dataset.value = value;
      render?.(b, value);
      b.onclick = () => choose(kind, value);
      opts.append(b);
    }
    r.append(opts);
    return r;
  };
  picker.append(
    row('Forma', 'shape', Object.entries(SHAPES).map(([k, v]) => [k, v.label])),
    row('Colore', 'color', COLORS.map((c) => [c, `#${c}`]), (b, c) => (b.style.background = `#${c}`)),
    row('Occhi', 'eyes', Object.entries(EYES).map(([k, v]) => [k, v.label])),
  );

  const foot = el('div', 'ap-foot');
  const rnd = el('button', 'pill-btn small', '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/></svg>Casuale');
  rnd.type = 'button';
  rnd.onclick = () => {
    state.icon = randomAvatar();
    state.parts = parseAvatar(state.icon);
    show();
  };
  const up = el('button', 'pill-btn small', 'Carica immagine');
  up.type = 'button';
  up.onclick = () => {
    const f = $('#iconFile');
    f.value = '';
    f.onchange = async () => {
      if (!f.files[0]) return;
      state.icon = await resizeImage(f.files[0]);
      show();
    };
    f.click();
  };
  foot.append(rnd, up);
  picker.append(foot);
  preview.onclick = () => (picker.hidden = !picker.hidden);

  return {
    get: () => state.icon,
    set: (v, open = false) => {
      state.icon = v || randomAvatar();
      if (isAvatar(state.icon)) state.parts = parseAvatar(state.icon);
      picker.hidden = !open;
      show();
    },
  };
}

function resizeImage(file, size = 128) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const ctx = c.getContext('2d');
      const s = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

const botIcon = setupIconPicker('#botIconPreview', '#botIconPicker');
const groupIcon = setupIconPicker('#groupIconPreview', '#groupIconPicker');

// ------------------------------------------------------------------ finestre bot e gruppo

function wireForm(form) {
  form.querySelector('[data-close]').onclick = () => form.closest('dialog').close();
  form.querySelector('[data-pick]').onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Apro…';
    try {
      const { path } = await api('POST', '/api/pick-folder', { initial: form.cwd.value });
      if (path) form.cwd.value = path;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sfoglia';
    }
  };
  const help = form.querySelector('[data-perm-help]');
  const upd = () => {
    const h = PERM_HELP[form.permissionMode.value];
    help.textContent = h.text;
    help.classList.toggle('warn', h.warn);
  };
  form.permissionMode.addEventListener('change', upd);
  return upd;
}

const botForm = $('#botForm');
const updBotHelp = wireForm(botForm);
let editingBot = null;

function openBotDialog(bot = null) {
  editingBot = bot;
  $('#botDialogTitle').textContent = bot ? `Modifica ${bot.name}` : 'Nuovo bot';
  $('#botSubmit').textContent = bot ? 'Salva' : 'Crea bot';
  $('#botError').textContent = '';
  botForm.name.value = bot?.name || '';
  botForm.description.value = bot?.description || '';
  botForm.cwd.value = bot?.cwd || S.bots[S.bots.length - 1]?.cwd || '';
  botForm.model.value = bot?.model ?? 'opus';
  botForm.permissionMode.value = bot?.permissionMode || 'ask';
  botForm.instructions.value = bot?.instructions || '';
  botForm.querySelector('.advanced').open = !!bot?.instructions;
  botIcon.set(bot?.icon || randomAvatar(), !bot);
  updBotHelp();
  $('#botDialog').showModal();
  if (!phoneLayout.matches) botForm.name.focus();
}

botForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: botForm.name.value,
    description: botForm.description.value,
    cwd: botForm.cwd.value,
    model: botForm.model.value,
    permissionMode: botForm.permissionMode.value,
    instructions: botForm.instructions.value,
    icon: botIcon.get(),
  };
  try {
    const saved = editingBot ? await api('PATCH', `/api/bots/${editingBot.id}`, body) : await api('POST', '/api/bots', body);
    $('#botDialog').close();
    if (!editingBot) {
      if (!entity(saved.id)) S.bots.push(saved);
      openChat(saved.id);
    }
  } catch (err) {
    $('#botError').textContent = err.message;
  }
});

const groupForm = $('#groupForm');
const updGroupHelp = wireForm(groupForm);
let editingGroup = null;
let selectedMembers = new Set();

function renderMemberPicker() {
  const box = $('#memberPicker');
  box.replaceChildren();
  if (!S.bots.length) {
    box.append(el('div', 'member-empty', 'Crea prima qualche bot: diventeranno i membri del gruppo.'));
    return;
  }
  for (const b of S.bots) {
    const m = el('div', `member${selectedMembers.has(b.id) ? ' on' : ''}`);
    m.append(avatar(b.icon));
    m.append(document.createTextNode(b.name));
    m.onclick = () => {
      selectedMembers.has(b.id) ? selectedMembers.delete(b.id) : selectedMembers.add(b.id);
      m.classList.toggle('on');
    };
    box.append(m);
  }
}

function openGroupDialog(group = null) {
  editingGroup = group;
  selectedMembers = new Set(group?.memberIds || []);
  $('#groupDialogTitle').textContent = group ? `Modifica ${group.name}` : 'Nuovo gruppo';
  $('#groupSubmit').textContent = group ? 'Salva' : 'Crea gruppo';
  $('#groupError').textContent = '';
  groupForm.name.value = group?.name || '';
  groupForm.description.value = group?.description || '';
  groupForm.cwd.value = group?.cwd || S.bots[0]?.cwd || '';
  groupForm.coordinatorName.value = group?.coordinatorName || '';
  groupForm.model.value = group?.model ?? 'opus';
  groupForm.permissionMode.value = group?.permissionMode || 'ask';
  groupForm.instructions.value = group?.instructions || '';
  groupForm.querySelector('.advanced').open = !!group?.instructions;
  groupIcon.set(group?.icon || randomAvatar(), !group);
  renderMemberPicker();
  updGroupHelp();
  $('#groupDialog').showModal();
  if (!phoneLayout.matches) groupForm.name.focus();
}

groupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: groupForm.name.value,
    description: groupForm.description.value,
    cwd: groupForm.cwd.value,
    coordinatorName: groupForm.coordinatorName.value,
    model: groupForm.model.value,
    permissionMode: groupForm.permissionMode.value,
    instructions: groupForm.instructions.value,
    icon: groupIcon.get(),
    memberIds: [...selectedMembers],
  };
  try {
    const saved = editingGroup ? await api('PATCH', `/api/groups/${editingGroup.id}`, body) : await api('POST', '/api/groups', body);
    $('#groupDialog').close();
    if (!editingGroup) {
      if (!entity(saved.id)) S.groups.push(saved);
      openChat(saved.id);
    }
  } catch (err) {
    $('#groupError').textContent = err.message;
  }
});

// ------------------------------------------------------------------ ragionamento

function effortBars(level) {
  const n = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 }[level] || 0;
  return `<span class="bars">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= n ? 'on' : ''}" style="height:${3 + i * 2}px"></i>`).join('')}</span>`;
}

function renderEffort() {
  const item = entity(S.current);
  if (!item) return;
  const level = item.effort ?? 'high';
  const [, label] = EFFORTS.find(([k]) => k === level) || EFFORTS[2];
  $('#effortBtn').innerHTML = `${effortBars(level)}<span>${esc(label)}</span>`;
  $('#effortBtn').title = isGroup(item.id)
    ? 'Intensità di ragionamento del coordinatore (i membri usano la propria)'
    : 'Intensità di ragionamento';
  const menu = $('#effortMenu');
  menu.replaceChildren(el('div', 'effort-title', 'Intensità di ragionamento'));
  for (const [key, name, desc] of EFFORTS) {
    const b = el('button', `effort-opt${key === level ? ' on' : ''}`);
    b.type = 'button';
    b.innerHTML = `${effortBars(key)}<span class="eo-text"><b>${esc(name)}</b><small>${esc(desc)}</small></span>`;
    b.onclick = async () => {
      menu.hidden = true;
      item.effort = key;
      renderEffort();
      try {
        await api('PATCH', `/api/${isGroup(item.id) ? 'groups' : 'bots'}/${item.id}`, { effort: key });
      } catch (err) {
        alertInline(err.message);
      }
    };
    menu.append(b);
  }
}

$('#effortBtn').onclick = (e) => {
  e.stopPropagation();
  $('#effortMenu').hidden = !$('#effortMenu').hidden;
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#effort')) $('#effortMenu').hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('#effortMenu').hidden = true;
});

// ------------------------------------------------------------------ utilizzo account

function fmtReset(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return 'si sta azzerando';
  const min = Math.round(ms / 60000);
  if (min < 60) return `si azzera tra ${min} min`;
  if (min < 24 * 60) return `si azzera tra ${Math.floor(min / 60)} h ${min % 60} min`;
  return `si azzera ${new Date(iso).toLocaleString('it-IT', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
}

const PLAN_NAMES = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise', free: 'Free', ultra: 'Ultra' };

function renderUsage() {
  const u = S.usage;
  const rows = $('#usageRows');
  $('#usagePlan').textContent = u?.plan ? PLAN_NAMES[u.plan] || u.plan : '';
  rows.replaceChildren();
  if (!u || (u.loading && !u.windows?.length)) {
    rows.append(el('div', 'usage-note', 'Lettura in corso…'));
    return;
  }
  if (!u.windows?.length) {
    rows.append(el('div', 'usage-note', esc(u.error || 'Dati di utilizzo non disponibili.')));
    return;
  }
  for (const w of u.windows) {
    const level = w.pct >= 90 ? 'crit' : w.pct >= 75 ? 'warn' : '';
    const r = el('div', `usage-row ${level}`);
    r.innerHTML = `<div class="usage-line"><span>${esc(w.label)}</span><b>${Math.round(w.pct)}%</b></div>
      <div class="usage-bar"><i style="width:${w.pct}%"></i></div>
      <div class="usage-reset">${esc(fmtReset(w.resetsAt))}</div>`;
    rows.append(r);
  }
}

$('#usage').onclick = async () => {
  $('#usage').classList.add('refreshing');
  try {
    S.usage = await api('POST', '/api/usage/refresh');
    renderUsage();
  } catch {}
  $('#usage').classList.remove('refreshing');
};
setInterval(renderUsage, 30_000);

$('#newBotBtn').onclick = () => openBotDialog();
$('#newGroupBtn').onclick = () => openGroupDialog();

// ------------------------------------------------------------------ accesso dal telefono (finestra sul computer)

const phone = { info: null, clients: 0 };

function renderPhoneClients() {
  const box = $('#phoneClients');
  if (!box) return;
  const n = phone.clients;
  box.textContent = n ? `${n === 1 ? 'Un telefono collegato' : `${n} telefoni collegati`} in questo momento.` : 'Nessun telefono collegato in questo momento.';
  box.classList.toggle('on', n > 0);
}

function renderPhone() {
  const i = phone.info;
  if (!i) return;
  $('#phoneEnabled').checked = i.enabled;
  $('#phoneError').textContent = i.error || (i.enabled && !i.addresses.length ? 'Questo computer non sembra collegato a una rete: collegalo al Wi-Fi.' : '');
  const show = i.enabled && i.running && i.addresses.length > 0;
  $('#phoneBox').hidden = !show;
  $('#phoneNewCode').hidden = !i.enabled;
  if (!show) return;
  // SVG generato dal nostro server (libreria qrcode), non da testo dell'utente
  $('#phoneQr').innerHTML = i.qr || '';
  $('#phoneUrl').textContent = i.addresses[0].url;
  $('#phoneCode').textContent = i.code;
  const others = i.addresses.slice(1);
  $('#phoneOther').hidden = !others.length;
  $('#phoneAddrs').replaceChildren(
    ...others.map((a) => {
      const li = el('li');
      li.textContent = `${a.url}  (${a.name})`;
      return li;
    }),
  );
  phone.clients = i.clients;
  renderPhoneClients();
}

async function openPhoneDialog() {
  $('#phoneError').textContent = '';
  $('#phoneDialog').showModal();
  try {
    phone.info = await api('GET', '/api/remote');
    renderPhone();
  } catch (err) {
    $('#phoneError').textContent = err.message;
  }
}

$('#phoneBtn').onclick = () => openPhoneDialog();
$('#phoneEnabled').onchange = async (e) => {
  const box = e.currentTarget;
  box.disabled = true;
  try {
    phone.info = await api('POST', '/api/remote', { enabled: box.checked });
    renderPhone();
  } catch (err) {
    $('#phoneError').textContent = err.message;
  } finally {
    box.disabled = false;
  }
};
$('#phoneNewCode').onclick = async () => {
  $('#phoneDialog').close();
  const ok = await confirmBox(
    'Cambia codice',
    'Tutti i telefoni collegati verranno scollegati e dovranno inquadrare il nuovo QR code.',
    'Cambia codice',
  );
  if (ok) phone.info = await api('POST', '/api/remote/new-code').catch((err) => ({ ...phone.info, error: err.message }));
  $('#phoneDialog').showModal();
  renderPhone();
};

// ------------------------------------------------------------------ avvio

async function start() {
  try {
    S.remote = (await api('GET', '/api/client')).remote;
  } catch {}
  document.body.classList.toggle('remote', S.remote);
  // sul telefono non si può aprire la finestra "Sfoglia" del computer: il percorso si scrive a mano
  for (const b of document.querySelectorAll('[data-pick]')) b.hidden = S.remote;
  for (const i of document.querySelectorAll('input[name="cwd"]')) {
    if (S.remote) i.placeholder = 'Percorso sul computer, es. C:\\Progetti\\sito';
  }
  $('#phoneBtn').hidden = S.remote;
  autoGrow();
  connect();
}
start();
