import { renderMarkdown, esc } from './markdown.js';
import { SHAPES, COLORS, isAvatar, parseAvatar, avatarString, randomAvatar, avatarSvg } from './avatars.js';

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
  collapsed: new Set(JSON.parse(localStorage.getItem('claudebot.collapsed') || '[]')), // gruppi chiusi nella barra
};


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
  if (!res.ok) throw new Error(data.error || `Errore ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ utilità

// Le chat esistono solo nei gruppi: "<gruppo>" è il coordinatore, "<gruppo>~<bot>" un membro.
const memberChatId = (groupId, botId) => `${groupId}~${botId}`;
const findBot = (id) => S.bots.find((b) => b.id === id);
const membersOf = (g) => g.memberIds.map(findBot).filter(Boolean);
const folderName = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

/** { group, item, isGroup } per la chat del coordinatore, { group, bot, item } per un membro; null se non esiste. */
function chatInfo(id) {
  if (!id) return null;
  const [gid, bid] = id.split('~');
  const group = S.groups.find((g) => g.id === gid);
  if (!group) return null;
  if (bid === undefined) return { id, group, item: group, isGroup: true };
  const bot = findBot(bid);
  if (!bot || !group.memberIds.includes(bid)) return null;
  return { id, group, bot, item: bot, isGroup: false };
}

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

const MODEL_LABELS = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', '': 'Predefinito' };
const MODELS = [
  ['opus', 'Il più capace: per codice e compiti complessi'],
  ['sonnet', 'Veloce e bravo: consuma meno di Opus'],
  ['haiku', 'Il più rapido ed economico, per compiti semplici'],
  ['fable', 'Modello della famiglia Fable'],
  ['', 'Lascia decidere a Claude Code'],
];

/** "claude-opus-5-5" → "Opus 5.5"; un alias ("sonnet") → "Sonnet". */
function modelName(id) {
  if (!id) return '';
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/.exec(id);
  if (!m) return MODEL_LABELS[id] ?? id;
  const fam = m[1][0].toUpperCase() + m[1].slice(1);
  return `${fam} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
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

let drag = null; // { id, kind } durante il trascinamento
let sidebarDirty = false;

function renderSidebar() {
  // mentre si trascina non si ridisegna (si perderebbe l'elemento trascinato): si recupera alla fine
  if (drag) return void (sidebarDirty = true);
  const botList = $('#botList');
  const groupList = $('#groupList');
  botList.replaceChildren();
  groupList.replaceChildren();

  if (!S.groups.length) groupList.append(el('li', 'empty-list', 'Nessun gruppo: creane uno.'));
  for (const g of S.groups) {
    const members = membersOf(g);
    const collapsed = S.collapsed.has(g.id) && members.length > 0;
    const block = el('li', 'group-block');
    block.draggable = true;
    block.dataset.sortId = g.id;
    block.dataset.sortKind = 'groups';
    const chats = [g.id, ...(collapsed ? members.map((b) => memberChatId(g.id, b.id)) : [])];
    const row = navItem('div', g, `${members.length ? `${members.length} bot` : 'Nessun bot'} · ${g.coordinatorName || 'Coordinatore'}`, g.id, chats);
    row.onclick = () => selectChat(g.id);
    if (members.length) {
      const tog = el('button', `nav-toggle${collapsed ? '' : ' open'}`, '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>');
      tog.type = 'button';
      tog.title = collapsed ? 'Mostra i bot del gruppo' : 'Nascondi i bot del gruppo';
      tog.onclick = (e) => {
        e.stopPropagation();
        collapsed ? S.collapsed.delete(g.id) : S.collapsed.add(g.id);
        localStorage.setItem('claudebot.collapsed', JSON.stringify([...S.collapsed]));
        renderSidebar();
      };
      row.append(tog);
    }
    block.append(row);
    if (!collapsed && members.length) {
      const ul = el('ul', 'member-list');
      for (const b of members) {
        const id = memberChatId(g.id, b.id);
        const li = navItem('li', b, b.description || 'Membro del gruppo', id, [id]);
        li.classList.add('member-row');
        li.onclick = () => selectChat(id);
        ul.append(li);
      }
      block.append(ul);
    }
    groupList.append(block);
  }

  if (!S.bots.length) botList.append(el('li', 'empty-list', 'Nessun bot: creane uno da aggiungere ai gruppi.'));
  for (const b of S.bots) {
    const inGroups = S.groups.filter((g) => g.memberIds.includes(b.id));
    const n = inGroups.length;
    const sub = `${n ? `${n} ${n === 1 ? 'gruppo' : 'gruppi'}` : 'Nessun gruppo'}${b.description ? ` · ${b.description}` : ''}`;
    const li = navItem('li', b, sub, null, inGroups.map((g) => memberChatId(g.id, b.id)));
    li.draggable = true;
    li.dataset.sortId = b.id;
    li.dataset.sortKind = 'bots';
    li.title = `${b.name}${b.description ? `\n${b.description}` : ''}\nClicca per modificare · trascina per cambiare l'ordine`;
    li.onclick = () => openBotDialog(b);
    botList.append(li);
  }
}

/** Riga della barra: `chats` sono le chat di cui mostrare permessi in attesa o lavoro in corso. */
function navItem(tag, item, sub, chatId, chats) {
  const li = el(tag, `nav-item${chatId && chatId === S.current ? ' active' : ''}`);
  li.append(avatar(item.icon));
  const t = el('div', 'nav-text');
  t.append(el('div', 'nav-name'), el('div', 'nav-sub'));
  t.firstChild.textContent = item.name;
  t.lastChild.textContent = sub;
  li.append(t);
  const waiting = chats.reduce((n, id) => n + (S.status.waiting[id] || 0), 0);
  if (waiting) li.append(el('span', 'nav-badge', String(waiting)));
  else if (chats.some((id) => S.status.busy[id])) li.append(el('span', 'busy-dot'));
  li.title = item.description || item.name;
  return li;
}

// ---- ordine con il trascinamento (gruppi tra gruppi, bot tra bot)
function clearDropMarks() {
  for (const n of document.querySelectorAll('.drop-before, .drop-after')) n.classList.remove('drop-before', 'drop-after');
}
function dropTarget(e) {
  const t = e.target.closest('[data-sort-id]');
  return t && drag && t.dataset.sortKind === drag.kind && t.dataset.sortId !== drag.id ? t : null;
}
function endDrag() {
  if (!drag) return;
  drag = null;
  clearDropMarks();
  document.querySelector('.dragging')?.classList.remove('dragging');
  if (sidebarDirty) {
    sidebarDirty = false;
    renderSidebar();
  }
}
const lists = $('.lists');
lists.addEventListener('dragstart', (e) => {
  const t = e.target.closest?.('[data-sort-id]');
  if (!t) return;
  drag = { id: t.dataset.sortId, kind: t.dataset.sortKind };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', drag.id);
  requestAnimationFrame(() => t.classList.add('dragging'));
});
lists.addEventListener('dragover', (e) => {
  if (!drag) return;
  const t = dropTarget(e);
  clearDropMarks();
  if (!t) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const r = t.getBoundingClientRect();
  t.classList.add(e.clientY < r.top + Math.min(r.height, 52) / 2 ? 'drop-before' : 'drop-after');
});
lists.addEventListener('drop', (e) => {
  const t = dropTarget(e);
  if (!t) return endDrag();
  e.preventDefault();
  const { id, kind } = drag;
  const after = t.classList.contains('drop-after');
  const moving = S[kind].find((x) => x.id === id);
  const rest = S[kind].filter((x) => x.id !== id);
  rest.splice(rest.findIndex((x) => x.id === t.dataset.sortId) + (after ? 1 : 0), 0, moving);
  S[kind] = rest;
  sidebarDirty = true;
  endDrag();
  api('POST', '/api/order', { kind, ids: rest.map((x) => x.id) }).catch((err) => alertInline(err.message));
});
lists.addEventListener('dragend', endDrag);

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
    renderModel();
    scrollBottom(true);
    $('#input').focus();
  } catch (e) {
    console.error(e);
  }
}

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
      <p>Crea un gruppo su una cartella o una repository e aggiungi i tuoi bot: il coordinatore divide il lavoro e i bot lo fanno in parallelo. I bot standard si creano una volta e si riusano in tutti i gruppi che vuoi.</p>
      <div class="actions"></div></div>`,
  );
  const a = $('.actions', w);
  const b1 = el('button', 'pill-btn primary', '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>Crea un gruppo');
  b1.onclick = () => openGroupDialog();
  const b2 = el('button', 'pill-btn', 'Crea un bot');
  b2.onclick = () => openBotDialog();
  a.append(b1, b2);
  $('#thread').replaceChildren(w);
}

function renderHeader() {
  const info = chatInfo(S.current);
  if (!info) return;
  const { item, group } = info;
  $('#chatHeader').hidden = false;
  $('#composerWrap').hidden = false;
  $('#hAvatar').replaceWith(Object.assign(avatar(item.icon), { id: 'hAvatar' }));
  const name = $('#hName');
  name.replaceChildren(document.createTextNode(item.name));
  const parts = [];
  if (info.isGroup) {
    name.append(el('span', 'tag', 'Gruppo'));
    const names = membersOf(group).map((b) => b.name);
    parts.push(names.length ? `${group.coordinatorName || 'Coordinatore'} → ${names.join(', ')}` : `${group.coordinatorName || 'Coordinatore'} · nessun bot`);
  } else {
    const tag = el('button', 'tag link', '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>');
    tag.type = 'button';
    tag.append(document.createTextNode(group.name));
    tag.title = 'Torna alla chat del gruppo';
    tag.onclick = () => selectChat(group.id);
    name.append(tag);
    if (item.description) parts.push(item.description);
  }
  parts.push(group.cwd);
  $('#hSub').textContent = parts.join('  ·  ');
  $('#hSub').title = group.cwd;
  $('#deleteBtn').title = info.isGroup ? 'Elimina gruppo' : 'Togli dal gruppo';
  $('#editBtn').title = info.isGroup ? 'Modifica gruppo' : `Modifica ${item.name} (vale in tutti i gruppi)`;
  requestAnimationFrame(autoGrow);
  renderModel();
  renderEffort();
  $('#input').placeholder = info.isGroup ? `Scrivi al coordinatore di ${group.name}…` : `Scrivi a ${item.name}…`;
  updateBusyUi();
}

function renderHero() {
  const info = chatInfo(S.current);
  const hero = $('#hero');
  hero.replaceChildren();
  if (!info) return;
  const { item, group } = info;
  hero.append(avatar(item.icon));
  const h1 = el('h1');
  h1.textContent = item.name;
  hero.append(h1);
  const desc = item.description || (info.isGroup ? '' : `Membro di ${group.name}`);
  if (desc) {
    const p = el('p');
    p.textContent = desc;
    hero.append(p);
  }
  const f = el('div', 'hero-folder');
  f.textContent = group.cwd;
  hero.append(f);
  const chips = el('div', 'chips');
  const ideas = info.isGroup
    ? membersOf(group).length
      ? ['Analizza il progetto e dividi il lavoro tra il team', 'Fai rivedere il codice e correggere i bug trovati', 'Aggiungi i test che mancano']
      : ['Spiegami com\'è fatto questo progetto', 'Trova e correggi i bug più evidenti', 'Scrivi un README per la cartella']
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
      if (m.meta?.duration) {
        const bits = [modelName(m.meta.model), fmtDuration(m.meta.duration)].filter(Boolean);
        node.append(el('div', 'meta', esc(bits.join('  ·  '))));
      }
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
  const bot = findBot(m.botId);
  const groupId = (S.current || '').split('~')[0];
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
  if (bot && chatInfo(memberChatId(groupId, bot.id))) {
    const go = el('button', 'link-btn', `Apri la chat di ${esc(bot.name)} →`);
    go.onclick = () => selectChat(memberChatId(groupId, bot.id));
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
  else hint.textContent = 'Invio per mandare · Maiusc+Invio per andare a capo';
  updateTyping();
}

// ------------------------------------------------------------------ WebSocket

function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => {
    S.connected = true;
    $('#conn').classList.add('ok');
    $('.conn-text').textContent = 'Connesso';
  };
  ws.onclose = () => {
    S.connected = false;
    $('#conn').classList.remove('ok');
    $('.conn-text').textContent = 'Riconnessione…';
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => handleEvent(JSON.parse(ev.data));
}

// Notifiche di sistema quando un bot finisce o chiede un permesso mentre guardi altro.
function maybeNotify(e) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const m = e.message;
  const away = document.hidden || !document.hasFocus() || e.chatId !== S.current;
  if (!m || !away) return;
  const info = chatInfo(e.chatId);
  if (!info) return;
  const item = { name: info.isGroup ? info.group.name : `${info.bot.name} (${info.group.name})` };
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
    selectChat(e.chatId);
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
      const lost = S.current && !chatInfo(S.current);
      renderSidebar();
      if (firstState || lost) {
        firstState = false;
        const fallback = lost ? S.current.split('~')[0] : null; // un membro tolto: si torna al suo gruppo
        selectChat((!lost && S.current) || (chatInfo(fallback) && fallback) || S.groups[0]?.id || null);
      } else if (S.current) {
        renderHeader();
        if (!S.messages.length) renderHero();
        // dopo una riconnessione ricarica i messaggi
        api('GET', `/api/chats/${S.current}/messages`).then((msgs) => {
          if (msgs.length !== S.messages.length) {
            S.messages = msgs;
            renderThread();
            scrollBottom(true);
          }
        }).catch(() => {});
      } else renderWelcome();
      break;
    }
    case 'status': {
      const prevPending = S.status.pendingPermissions || [];
      S.status = { busy: e.busy, waiting: e.waiting, pendingPermissions: e.pendingPermissions };
      renderSidebar();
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
      if (e.message.meta?.model) renderModel();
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
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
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
  navigator.clipboard.writeText(code).then(() => {
    btn.textContent = 'Copiato';
    setTimeout(() => (btn.textContent = 'Copia'), 1200);
  });
});

// ------------------------------------------------------------------ azioni intestazione

$('#editBtn').onclick = () => {
  const info = chatInfo(S.current);
  if (!info) return;
  info.isGroup ? openGroupDialog(info.group) : openBotDialog(info.bot);
};

$('#resetBtn').onclick = async () => {
  const info = chatInfo(S.current);
  if (!info) return;
  const ok = info.isGroup
    ? await confirmBox(
        'Nuova conversazione',
        `Il coordinatore e i bot di "${info.group.name}" ripartiranno da zero e tutte le chat del gruppo verranno cancellate. I file nella cartella non vengono toccati.`,
        'Ricomincia',
      )
    : await confirmBox(
        'Nuova conversazione',
        `La conversazione di "${info.bot.name}" nel gruppo "${info.group.name}" verrà cancellata e ripartirà da zero. Il resto del gruppo non cambia.`,
        'Ricomincia',
      );
  if (ok) api('POST', `/api/chats/${info.id}/reset`).catch((e) => alertInline(e.message));
};

$('#deleteBtn').onclick = async () => {
  const info = chatInfo(S.current);
  if (!info) return;
  if (info.isGroup) {
    const ok = await confirmBox(
      'Elimina gruppo',
      `Il gruppo "${info.group.name}" e le sue chat verranno eliminati. I bot standard restano e i file nella cartella non vengono toccati.`,
      'Elimina',
    );
    if (ok) await api('DELETE', `/api/groups/${info.group.id}`).catch((e) => alertInline(e.message));
    return;
  }
  const ok = await confirmBox(
    'Togli dal gruppo',
    `"${info.bot.name}" non farà più parte di "${info.group.name}". Il bot standard resta e puoi riaggiungerlo quando vuoi.`,
    'Togli',
  );
  if (!ok) return;
  await api('PATCH', `/api/groups/${info.group.id}`, { memberIds: info.group.memberIds.filter((id) => id !== info.bot.id) }).catch((e) =>
    alertInline(e.message),
  );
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
    // le anteprime delle forme seguono il colore scelto
    for (const b of picker.querySelectorAll('[data-kind="shape"]')) b.innerHTML = avatarSvg(avatarString({ ...state.parts, shape: b.dataset.value }));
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
  const pick = form.querySelector('[data-pick]');
  if (pick) {
    pick.onclick = async (e) => {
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
  }
  const help = form.querySelector('[data-perm-help]');
  const upd = () => {
    const h = PERM_HELP[form.permissionMode.value];
    help.textContent = h.text;
    help.classList.toggle('warn', h.warn);
  };
  form.permissionMode.addEventListener('change', upd);
  return upd;
}

/** Scelta multipla a pastiglie (bot in un gruppo, gruppi di un bot). */
function chipPicker(box, items, selected, empty) {
  box.replaceChildren();
  if (!items.length && empty) box.append(el('div', 'member-empty', empty));
  for (const it of items) {
    const m = el('div', `member${selected.has(it.id) ? ' on' : ''}`);
    m.append(avatar(it.icon));
    m.append(document.createTextNode(it.name));
    m.title = it.description || it.name;
    m.onclick = () => {
      selected.has(it.id) ? selected.delete(it.id) : selected.add(it.id);
      m.classList.toggle('on');
    };
    box.append(m);
  }
}

// ---- bot standard
const botForm = $('#botForm');
const updBotHelp = wireForm(botForm);
let editingBot = null;
let botGroups = new Set();
let onBotCreated = null; // se la finestra è stata aperta da quella di un gruppo

function openBotDialog(bot = null, { fromGroup = false, onCreate = null } = {}) {
  editingBot = bot;
  onBotCreated = onCreate;
  botGroups = new Set(bot ? S.groups.filter((g) => g.memberIds.includes(bot.id)).map((g) => g.id) : []);
  $('#botDialogTitle').textContent = bot ? `Modifica ${bot.name}` : 'Nuovo bot';
  $('#botSubmit').textContent = bot ? 'Salva' : 'Crea bot';
  $('#botDelete').hidden = !bot;
  $('#botError').textContent = '';
  botForm.name.value = bot?.name || '';
  botForm.description.value = bot?.description || '';
  botForm.model.value = bot?.model ?? 'opus';
  botForm.permissionMode.value = bot?.permissionMode || 'ask';
  botForm.instructions.value = bot?.instructions || '';
  botForm.querySelector('.advanced').open = !!bot?.instructions;
  // dalla finestra di un gruppo i gruppi si scelgono lì
  $('#botGroupsField').hidden = fromGroup || !S.groups.length;
  chipPicker($('#botGroupPicker'), S.groups, botGroups);
  botIcon.set(bot?.icon || randomAvatar(), !bot);
  updBotHelp();
  $('#botDialog').showModal();
  botForm.name.focus();
}

botForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: botForm.name.value,
    description: botForm.description.value,
    model: botForm.model.value,
    permissionMode: botForm.permissionMode.value,
    instructions: botForm.instructions.value,
    icon: botIcon.get(),
  };
  if (!$('#botGroupsField').hidden) body.groupIds = [...botGroups];
  try {
    const saved = editingBot ? await api('PATCH', `/api/bots/${editingBot.id}`, body) : await api('POST', '/api/bots', body);
    $('#botDialog').close();
    if (!editingBot) {
      if (!findBot(saved.id)) S.bots.push(saved);
      onBotCreated?.(saved);
    }
  } catch (err) {
    $('#botError').textContent = err.message;
  }
});

$('#botDelete').onclick = async () => {
  const bot = editingBot;
  if (!bot) return;
  const n = S.groups.filter((g) => g.memberIds.includes(bot.id)).length;
  const ok = await confirmBox(
    'Elimina bot',
    `"${bot.name}" verrà eliminato${n ? ` e tolto da ${n === 1 ? '1 gruppo' : `${n} gruppi`}, insieme alle sue chat nei gruppi` : ''}. I file nelle cartelle non vengono toccati.`,
    'Elimina',
  );
  if (!ok) return;
  try {
    await api('DELETE', `/api/bots/${bot.id}`);
    $('#botDialog').close();
  } catch (err) {
    $('#botError').textContent = err.message;
  }
};

// ---- gruppi
const groupForm = $('#groupForm');
const updGroupHelp = wireForm(groupForm);
let editingGroup = null;
let selectedMembers = new Set();

function renderMemberPicker() {
  const box = $('#memberPicker');
  chipPicker(box, S.bots, selectedMembers);
  const add = el('button', 'member add', '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>Nuovo bot');
  add.type = 'button';
  add.title = 'Crea un bot standard e aggiungilo a questo gruppo';
  add.onclick = () =>
    openBotDialog(null, {
      fromGroup: true,
      onCreate: (bot) => {
        selectedMembers.add(bot.id);
        renderMemberPicker();
      },
    });
  box.append(add);
  if (!S.bots.length) box.append(el('div', 'member-empty', 'Puoi anche lasciarlo vuoto: il coordinatore farà il lavoro da solo.'));
}

function openGroupDialog(group = null) {
  editingGroup = group;
  selectedMembers = new Set(group?.memberIds || []);
  $('#groupDialogTitle').textContent = group ? `Modifica ${group.name}` : 'Nuovo gruppo';
  $('#groupSubmit').textContent = group ? 'Salva' : 'Crea gruppo';
  $('#groupError').textContent = '';
  groupForm.name.value = group?.name || '';
  groupForm.description.value = group?.description || '';
  groupForm.cwd.value = group?.cwd || S.groups[S.groups.length - 1]?.cwd || '';
  groupForm.coordinatorName.value = group?.coordinatorName || '';
  groupForm.model.value = group?.model ?? 'opus';
  groupForm.permissionMode.value = group?.permissionMode || 'ask';
  groupForm.instructions.value = group?.instructions || '';
  groupForm.querySelector('.advanced').open = !!group?.instructions;
  groupIcon.set(group?.icon || randomAvatar(), !group);
  renderMemberPicker();
  updGroupHelp();
  $('#groupDialog').showModal();
  groupForm.name.focus();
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
    // l'ordine dei membri segue quello dei bot nella barra
    memberIds: S.bots.map((b) => b.id).filter((id) => selectedMembers.has(id)),
  };
  try {
    const saved = editingGroup ? await api('PATCH', `/api/groups/${editingGroup.id}`, body) : await api('POST', '/api/groups', body);
    $('#groupDialog').close();
    if (!editingGroup) {
      if (!S.groups.some((g) => g.id === saved.id)) S.groups.push(saved);
      selectChat(saved.id);
    }
  } catch (err) {
    $('#groupError').textContent = err.message;
  }
});

// ------------------------------------------------------------------ modello

/**
 * Etichetta del modello nella barra di scrittura: il modello scelto per il bot (o per il coordinatore),
 * con la versione esatta presa dall'ultima risposta di questa chat quando corrisponde.
 */
function renderModel() {
  const info = chatInfo(S.current);
  if (!info) return;
  const alias = info.item.model ?? '';
  const last = [...S.messages].reverse().find((m) => m.meta?.model);
  const exact = last && (!alias || last.meta.model.includes(alias)) ? modelName(last.meta.model) : '';
  const label = exact || MODEL_LABELS[alias] || alias;
  const chip = $('#modelChip');
  chip.innerHTML = `<svg viewBox="0 0 24 24"><path d="M12 3l2.2 5.4L20 10l-5.8 1.6L12 17l-2.2-5.4L4 10l5.8-1.6z"/></svg><span>${esc(label)}</span>`;
  chip.title = info.isGroup
    ? `Modello del coordinatore: ${label} (i bot usano il proprio)`
    : `Modello di ${info.item.name}: ${label} (vale in tutti i suoi gruppi)`;

  const menu = $('#modelMenu');
  menu.replaceChildren(el('div', 'effort-title', info.isGroup ? 'Modello del coordinatore' : 'Modello'));
  for (const [key, desc] of MODELS) {
    const b = el('button', `effort-opt${key === alias ? ' on' : ''}`);
    b.type = 'button';
    b.innerHTML = `<span class="eo-text"><b>${esc(MODEL_LABELS[key])}</b><small>${esc(desc)}</small></span>`;
    b.onclick = async () => {
      menu.hidden = true;
      if (key === alias) return;
      info.item.model = key;
      renderModel();
      try {
        await api('PATCH', `/api/${info.isGroup ? 'groups' : 'bots'}/${info.item.id}`, { model: key });
      } catch (err) {
        info.item.model = alias;
        renderModel();
        alertInline(err.message);
      }
    };
    menu.append(b);
  }
}

$('#modelChip').onclick = (e) => {
  e.stopPropagation();
  $('#effortMenu').hidden = true;
  $('#modelMenu').hidden = !$('#modelMenu').hidden;
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#model')) $('#modelMenu').hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('#modelMenu').hidden = true;
});

// ------------------------------------------------------------------ ragionamento

function effortBars(level) {
  const n = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 }[level] || 0;
  return `<span class="bars">${[1, 2, 3, 4, 5].map((i) => `<i class="${i <= n ? 'on' : ''}" style="height:${3 + i * 2}px"></i>`).join('')}</span>`;
}

function renderEffort() {
  const info = chatInfo(S.current);
  if (!info) return;
  const { item } = info;
  const level = item.effort ?? 'high';
  const [, label] = EFFORTS.find(([k]) => k === level) || EFFORTS[2];
  $('#effortBtn').innerHTML = `${effortBars(level)}<span>${esc(label)}</span>`;
  $('#effortBtn').title = info.isGroup
    ? 'Intensità di ragionamento del coordinatore (i bot usano la propria)'
    : `Intensità di ragionamento di ${item.name} (vale in tutti i suoi gruppi)`;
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
        await api('PATCH', `/api/${info.isGroup ? 'groups' : 'bots'}/${item.id}`, { effort: key });
      } catch (err) {
        alertInline(err.message);
      }
    };
    menu.append(b);
  }
}

$('#effortBtn').onclick = (e) => {
  e.stopPropagation();
  $('#modelMenu').hidden = true;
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

autoGrow();
connect();
