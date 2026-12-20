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
import * as remote from './remote.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1'; // solo da questo computer: gli agenti possono modificare file
// (il telefono passa da un secondo server, acceso solo su richiesta e protetto da codice: vedi remote.js)
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '4kb' })); // modulo di collegamento del telefono
// Regole di sicurezza della pagina: la connessione WebSocket solo verso lo stesso indirizzo da cui arriva la pagina.
app.use((req, res, next) => {
  const host = /^[\w.:[\]-]+$/.test(req.headers.host || '') ? req.headers.host : 'localhost';
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://${host}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
  );
  next();
});
// Dal telefono: solo se collegato con il codice.
app.use(remote.guard);
// Dal computer: le richieste che cambiano qualcosa devono arrivare da questa pagina, non da altri siti.
app.use((req, res, next) => {
  if (req.remote) return next();
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !LOCAL_ORIGIN.test(origin)) {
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

function botFields(body, existing = {}) {
  const b = {
    name: body.name !== undefined ? clean(body.name, 60) : existing.name,
    icon: body.icon !== undefined ? cleanIcon(body.icon) : existing.icon,
    description: body.description !== undefined ? clean(body.description, 500) : existing.description,
    instructions: body.instructions !== undefined ? clean(body.instructions, 8000) : existing.instructions,
    cwd: body.cwd !== undefined ? cleanPath(body.cwd) : existing.cwd,
    model: body.model !== undefined ? (MODELS.includes(body.model) ? body.model : '') : existing.model,
    permissionMode:
      body.permissionMode !== undefined ? (MODES.includes(body.permissionMode) ? body.permissionMode : 'ask') : existing.permissionMode,
    effort: body.effort !== undefined ? (EFFORTS.includes(body.effort) ? body.effort : '') : (existing.effort ?? 'high'),
  };
  return b;
}

const publicState = () => ({ ...store.getDb(), status: agents.statusSnapshot() });

function sendState() {
  broadcast({ type: 'state', state: publicState() });
}

// ------------------------------------------------------------ API

app.get('/api/state', (req, res) => res.json(publicState()));

// La pagina chiede se è aperta sul computer o sul telefono (sul telefono "Sfoglia" non avrebbe senso).
app.get('/api/client', (req, res) => res.json({ remote: Boolean(req.remote) }));

app.post('/api/usage/refresh', async (req, res) => {
  await refreshUsage();
  res.json(getUsage());
});

app.post('/api/bots', (req, res) => {
  const f = botFields(req.body);
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  if (store.findBotByName(f.name)) return res.status(400).json({ error: 'Esiste già un bot con questo nome.' });
  const err = validFolder(f.cwd);
  if (err) return res.status(400).json({ error: err });
  const bot = { id: store.newId('b'), ...f, sessions: {}, createdAt: Date.now() };
  store.getDb().bots.push(bot);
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
  const err = validFolder(f.cwd);
  if (err) return res.status(400).json({ error: err });
  Object.assign(bot, f);
  store.saveDb();
  sendState();
  res.json(bot);
});

app.delete('/api/bots/:id', (req, res) => {
  const db = store.getDb();
  const bot = store.findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot inesistente.' });
  agents.stopChat(bot.id);
  db.bots = db.bots.filter((b) => b.id !== bot.id);
  for (const g of db.groups) g.memberIds = g.memberIds.filter((id) => id !== bot.id);
  store.deleteChat(bot.id);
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
    memberIds: pick('memberIds', (v) => (Array.isArray(v) ? v.filter((id) => store.findBot(id)) : [])),
  };
}

app.post('/api/groups', (req, res) => {
  const f = groupFields(req.body);
  if (!f.name) return res.status(400).json({ error: 'Il nome è obbligatorio.' });
  const err = validFolder(f.cwd);
  if (err) return res.status(400).json({ error: err });
  if (!f.memberIds.length) return res.status(400).json({ error: 'Scegli almeno un bot per il gruppo.' });
  const group = { id: store.newId('g'), ...f, sessions: {}, createdAt: Date.now() };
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
  if (!f.memberIds.length) return res.status(400).json({ error: 'Scegli almeno un bot per il gruppo.' });
  Object.assign(group, f);
  store.saveDb();
  sendState();
  res.json(group);
});

app.delete('/api/groups/:id', (req, res) => {
  const db = store.getDb();
  const group = store.findGroup(req.params.id);
  if (!group) return res.status(404).json({ error: 'Gruppo inesistente.' });
  agents.stopChat(group.id);
  db.groups = db.groups.filter((g) => g.id !== group.id);
  store.deleteChat(group.id);
  store.saveDb();
  sendState();
  res.json({ ok: true });
});

const entityOf = (chatId) => store.findBot(chatId) || store.findGroup(chatId);

app.get('/api/chats/:id/messages', (req, res) => {
  if (!entityOf(req.params.id)) return res.status(404).json({ error: 'Chat inesistente.' });
  res.json(store.getMessages(req.params.id));
});

app.post('/api/chats/:id/messages', (req, res) => {
  const id = req.params.id;
  const text = clean(req.body.text, 100_000);
  if (!text) return res.status(400).json({ error: 'Messaggio vuoto.' });
  if (store.findBot(id)) agents.sendToBot(id, text);
  else if (store.findGroup(id)) agents.sendToGroup(id, text);
  else return res.status(404).json({ error: 'Chat inesistente.' });
  res.json({ ok: true });
});

app.post('/api/chats/:id/stop', (req, res) => {
  agents.stopChat(req.params.id);
  res.json({ ok: true });
});

app.post('/api/chats/:id/reset', (req, res) => {
  const entity = entityOf(req.params.id);
  if (!entity) return res.status(404).json({ error: 'Chat inesistente.' });
  agents.resetChat(req.params.id, entity);
  res.json({ ok: true });
});

app.post('/api/permissions/:id', (req, res) => {
  agents.answerPermission(req.params.id, req.body.allow);
  res.json({ ok: true });
});

app.post('/api/pick-folder', remote.localOnly, async (req, res) => {
  res.json({ path: await pickFolder(req.body?.initial || '') });
});

// ------------------------------------------------------------ accesso dal telefono (solo dal computer)

const remoteClients = () => [...wss.clients].filter((ws) => ws.remote && ws.readyState === 1).length;
const sendRemoteInfo = async (res) => res.json(await remote.info(remoteClients()));

app.get('/api/remote', remote.localOnly, (req, res) => sendRemoteInfo(res));

app.post('/api/remote', remote.localOnly, async (req, res) => {
  await remote.setEnabled(Boolean(req.body?.enabled));
  if (!req.body?.enabled) disconnectRemote();
  sendRemoteInfo(res);
});

app.post('/api/remote/new-code', remote.localOnly, (req, res) => {
  remote.regenerateCode();
  disconnectRemote();
  sendRemoteInfo(res);
});

// ------------------------------------------------------------ WebSocket

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

function broadcast(event) {
  const data = JSON.stringify(event);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
}
agents.setBroadcast(broadcast);
setUsageBroadcast(broadcast);

/** Avvisa le pagine del computer di quanti telefoni sono collegati. */
function pushRemoteClients() {
  const data = JSON.stringify({ type: 'remote_clients', count: remoteClients() });
  for (const ws of wss.clients) if (!ws.remote && ws.readyState === 1) ws.send(data);
}

/** Scollega i telefoni (accesso disattivato o codice cambiato): la pagina mostrerà di nuovo il collegamento. */
function disconnectRemote() {
  for (const ws of wss.clients) if (ws.remote) ws.close(4001, 'unpaired');
  setTimeout(pushRemoteClients, 100);
}

function handleUpgrade(req, socket, head) {
  const reject = (code) => {
    socket.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  if (new URL(req.url, 'http://x').pathname !== '/ws') return reject('404 Not Found');
  const origin = req.headers.origin || '';
  if (req.remote) {
    // Telefono: pagina servita da questo stesso indirizzo e telefono collegato con il codice.
    if (origin !== `http://${req.headers.host}`) return reject('403 Forbidden');
    if (!remote.isPaired(req)) return reject('401 Unauthorized');
  } else if (origin && !LOCAL_ORIGIN.test(origin)) {
    // Computer: accetta solo pagine servite da questo server.
    return reject('403 Forbidden');
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.remote = Boolean(req.remote);
    wss.emit('connection', ws, req);
  });
}
server.on('upgrade', handleUpgrade);
remote.setHandlers({ app, upgrade: handleUpgrade });

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'state', state: publicState() }));
  ws.send(JSON.stringify({ type: 'usage', usage: getUsage() }));
  if (ws.remote) {
    pushRemoteClients();
    ws.on('close', pushRemoteClients);
  } else ws.send(JSON.stringify({ type: 'remote_clients', count: remoteClients() }));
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
  await remote.initRemote();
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
