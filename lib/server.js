// ClaudeBot: server locale (HTTP + WebSocket) che gestisce più agenti Claude in parallelo.
// Lo avviano sia server.js (modalità browser) sia electron/main.js (programma per Windows).
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import * as store from './store.js';
import * as agents from './agents.js';
import { pickFolder } from './folder.js';
import { getUsage, refreshUsage, setUsageBroadcast, startUsagePolling } from './usage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1'; // solo da questo computer: gli agenti possono modificare file

const app = express();
app.use(express.json({ limit: '4mb' }));
// Le richieste che cambiano qualcosa devono arrivare da questa pagina, non da altri siti.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    return res.status(403).json({ error: 'Origine non consentita.' });
  }
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));

const MODELS = ['', 'opus', 'sonnet', 'haiku', 'fable'];
const MODES = ['ask', 'edits', 'full'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

const clean = (v, max = 4000) => String(v ?? '').trim().slice(0, max);
// Percorso scritto a mano o incollato da Esplora file ("Copia come percorso" aggiunge le virgolette).
const cleanPath = (v) => clean(v, 1000).replace(/^["']+|["']+$/g, '').trim();

const DEFAULT_ICON = 'avatar:circle:f4f4f5:dots';

function cleanIcon(icon) {
  const s = String(icon ?? '').trim();
  if (/^avatar:[a-z]+:[0-9a-f]{6}:[a-z]+$/.test(s)) return s;
  if (s.startsWith('data:image/')) return s.length < 600_000 ? s : DEFAULT_ICON;
  return s.slice(0, 16) || DEFAULT_ICON;
}

function validFolder(cwd) {
  if (!cwd) return 'Scegli una cartella di lavoro.';
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return `La cartella "${cwd}" non esiste.`;
  return null;
}

// Bot standard: modelli riutilizzabili da aggiungere ai gruppi (la cartella è quella del gruppo).
function botFields(body, existing = {}) {
  const pick = (k, fn) => (body[k] !== undefined ? fn(body[k]) : existing[k]);
  return {
    name: pick('name', (v) => clean(v, 60)),
    icon: pick('icon', cleanIcon),
    description: pick('description', (v) => clean(v, 500)),
    instructions: pick('instructions', (v) => clean(v, 8000)),
    model: pick('model', (v) => (MODELS.includes(v) ? v : '')),
    permissionMode: pick('permissionMode', (v) => (MODES.includes(v) ? v : 'ask')),
    effort: body.effort !== undefined ? (EFFORTS.includes(body.effort) ? body.effort : '') : (existing.effort ?? 'high'),
  };
}

const publicState = () => ({ ...store.getDb(), status: agents.statusSnapshot() });

function sendState() {
  broadcast({ type: 'state', state: publicState() });
}

// ------------------------------------------------------------ API

app.get('/api/state', (req, res) => res.json(publicState()));

app.post('/api/usage/refresh', async (req, res) => {
  await refreshUsage();
  res.json(getUsage());
});

/** Toglie un bot da un gruppo: ferma il suo lavoro lì; la sua chat resta su disco se lo si riaggiunge. */
function removeMember(group, botId) {
  if (!group.memberIds.includes(botId)) return;
  agents.stopChat(store.memberChatId(group.id, botId));
  group.memberIds = group.memberIds.filter((id) => id !== botId);
}

/** Mette il bot esattamente nei gruppi indicati (dalla finestra del bot). */
function setBotGroups(bot, groupIds) {
  if (!Array.isArray(groupIds)) return;
  const want = new Set(groupIds);
  for (const g of store.getDb().groups) {
    if (want.has(g.id) && !g.memberIds.includes(bot.id)) g.memberIds.push(bot.id);
    else if (!want.has(g.id)) removeMember(g, bot.id);
  }
}

const BOT_DEFAULTS = { icon: DEFAULT_ICON, description: '', instructions: '', model: '', permissionMode: 'ask' };

app.post('/api/bots', (req, res) => {
  const f = botFields(req.body, BOT_DEFAULTS);
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  if (store.findBotByName(f.name)) return res.status(400).json({ error: 'Esiste già un bot con questo nome.' });
  const bot = { id: store.newId('b'), ...f, createdAt: Date.now() };
  store.getDb().bots.push(bot);
  setBotGroups(bot, req.body.groupIds);
  store.saveDb();
  sendState();
  res.json(bot);
});

app.patch('/api/bots/:id', (req, res) => {
  const bot = store.findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot inesistente.' });
  const f = botFields(req.body, bot);
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  const same = store.findBotByName(f.name);
  if (same && same.id !== bot.id) return res.status(400).json({ error: 'Esiste già un bot con questo nome.' });
  Object.assign(bot, f);
  setBotGroups(bot, req.body.groupIds);
  store.saveDb();
  sendState();
  res.json(bot);
});

app.delete('/api/bots/:id', (req, res) => {
  const db = store.getDb();
  const bot = store.findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot inesistente.' });
  for (const g of db.groups) {
    if (g.memberIds.includes(bot.id)) {
      removeMember(g, bot.id);
      store.deleteChat(store.memberChatId(g.id, bot.id));
    }
    if (g.memberSessions) delete g.memberSessions[bot.id];
  }
  db.bots = db.bots.filter((b) => b.id !== bot.id);
  store.saveDb();
  sendState();
  res.json({ ok: true });
});

function groupFields(body, existing = {}) {
  const pick = (k, fn) => (body[k] !== undefined ? fn(body[k]) : existing[k]);
  return {
    name: pick('name', (v) => clean(v, 60)),
    icon: pick('icon', cleanIcon),
    description: pick('description', (v) => clean(v, 1000)),
    instructions: pick('instructions', (v) => clean(v, 8000)),
    coordinatorName: pick('coordinatorName', (v) => clean(v, 60) || 'Coordinatore'),
    cwd: pick('cwd', cleanPath),
    model: pick('model', (v) => (MODELS.includes(v) ? v : '')),
    permissionMode: pick('permissionMode', (v) => (MODES.includes(v) ? v : 'ask')),
    effort: body.effort !== undefined ? (EFFORTS.includes(body.effort) ? body.effort : '') : (existing.effort ?? 'high'),
    memberIds: pick('memberIds', (v) => (Array.isArray(v) ? [...new Set(v)].filter((id) => store.findBot(id)) : [])) ?? [],
  };
}

app.post('/api/groups', (req, res) => {
  const f = groupFields(req.body, { ...BOT_DEFAULTS, coordinatorName: 'Coordinatore', cwd: '', memberIds: [] });
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  const err = validFolder(f.cwd);
  if (err) return res.status(400).json({ error: err });
  const group = { id: store.newId('g'), ...f, sessions: {}, memberSessions: {}, createdAt: Date.now() };
  store.getDb().groups.push(group);
  store.saveDb();
  sendState();
  res.json(group);
});

app.patch('/api/groups/:id', (req, res) => {
  const group = store.findGroup(req.params.id);
  if (!group) return res.status(404).json({ error: 'Gruppo inesistente.' });
  const f = groupFields(req.body, group);
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  const err = validFolder(f.cwd);
  if (err) return res.status(400).json({ error: err });
  for (const id of group.memberIds) if (!f.memberIds.includes(id)) removeMember(group, id);
  Object.assign(group, f);
  store.saveDb();
  sendState();
  res.json(group);
});

app.delete('/api/groups/:id', (req, res) => {
  const db = store.getDb();
  const group = store.findGroup(req.params.id);
  if (!group) return res.status(404).json({ error: 'Gruppo inesistente.' });
  agents.stopGroup(group);
  db.groups = db.groups.filter((g) => g.id !== group.id);
  store.deleteChat(group.id);
  for (const id of group.memberIds) store.deleteChat(store.memberChatId(group.id, id));
  store.saveDb();
  sendState();
  res.json({ ok: true });
});

// Ordine nella barra laterale (trascinando): { kind: 'bots' | 'groups', ids: [...] }.
app.post('/api/order', (req, res) => {
  const { kind, ids } = req.body || {};
  if (!['bots', 'groups'].includes(kind) || !Array.isArray(ids)) return res.status(400).json({ error: 'Ordine non valido.' });
  const db = store.getDb();
  const pos = new Map(ids.map((id, i) => [id, i]));
  const rank = (x) => (pos.has(x.id) ? pos.get(x.id) : Infinity);
  db[kind] = db[kind]
    .map((x, i) => [x, i])
    .sort(([a, i], [b, j]) => rank(a) - rank(b) || i - j)
    .map(([x]) => x);
  store.saveDb();
  sendState();
  res.json({ ok: true });
});

app.get('/api/chats/:id/messages', (req, res) => {
  if (!store.resolveChat(req.params.id)) return res.status(404).json({ error: 'Chat inesistente.' });
  res.json(store.getMessages(req.params.id));
});

app.post('/api/chats/:id/messages', (req, res) => {
  const r = store.resolveChat(req.params.id);
  if (!r) return res.status(404).json({ error: 'Chat inesistente.' });
  const text = clean(req.body.text, 100_000);
  if (!text) return res.status(400).json({ error: 'Messaggio vuoto.' });
  if (r.bot) agents.sendToMember(r.group.id, r.bot.id, text);
  else agents.sendToGroup(r.group.id, text);
  res.json({ ok: true });
});

app.post('/api/chats/:id/stop', (req, res) => {
  agents.stopChat(req.params.id);
  res.json({ ok: true });
});

app.post('/api/chats/:id/reset', (req, res) => {
  if (!store.resolveChat(req.params.id)) return res.status(404).json({ error: 'Chat inesistente.' });
  agents.resetChat(req.params.id);
  res.json({ ok: true });
});

app.post('/api/permissions/:id', (req, res) => {
  agents.answerPermission(req.params.id, req.body.allow);
  res.json({ ok: true });
});

app.post('/api/pick-folder', async (req, res) => {
  res.json({ path: await pickFolder(req.body?.initial || '') });
});

// ------------------------------------------------------------ WebSocket

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('error', () => {}); // ripete gli errori di `server` (es. porta occupata), già gestiti in listen()

function broadcast(event) {
  const data = JSON.stringify(event);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
}
agents.setBroadcast(broadcast);
setUsageBroadcast(broadcast);

wss.on('connection', (ws, req) => {
  // Accetta solo pagine servite da questo server.
  const origin = req.headers.origin || '';
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return ws.close();
  ws.send(JSON.stringify({ type: 'state', state: publicState() }));
  ws.send(JSON.stringify({ type: 'usage', usage: getUsage() }));
});

function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

/**
 * Avvia il server. Con fallbackToRandom, se la porta è occupata ne usa una libera.
 * Restituisce { url, port }.
 */
export async function startServer({ port = 3777, fallbackToRandom = false } = {}) {
  let actual;
  try {
    actual = await listen(port);
  } catch (err) {
    if (!(fallbackToRandom && err.code === 'EADDRINUSE')) throw err;
    actual = await listen(0);
  }
  startUsagePolling();
  process.on('exit', () => {
    try {
      store.flushAll();
    } catch {}
  });
  return { url: `http://localhost:${actual}`, port: actual };
}

export const isBusy = () => Object.keys(agents.statusSnapshot().busy).length > 0;
export const flushAll = () => store.flushAll();
export const stopAll = () => {
  for (const id of Object.keys(agents.statusSnapshot().busy)) agents.stopChat(id);
};
