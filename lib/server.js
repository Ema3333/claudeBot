// ClaudeBot: local server (HTTP + WebSocket) that manages multiple Claude agents in parallel.
// Started by both server.js (browser mode) and electron/main.js (Windows program).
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
import { getModels, setModelsBroadcast } from './models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1'; // only from this computer: agents can modify files

const app = express();
app.use(express.json({ limit: '4mb' }));
// Requests that change something must come from this page, not from other sites.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));

const MODELS = ['', 'opus', 'sonnet', 'haiku', 'fable'];
const MODES = ['ask', 'edits', 'full'];
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

const clean = (v, max = 4000) => String(v ?? '').trim().slice(0, max);
// Path typed by hand or pasted from File Explorer ("Copy as path" adds the quotes).
const cleanPath = (v) => clean(v, 1000).replace(/^["']+|["']+$/g, '').trim();

const DEFAULT_ICON = 'avatar:circle:f4f4f5:dots';

function cleanIcon(icon) {
  const s = String(icon ?? '').trim();
  if (/^avatar:[a-z]+:[0-9a-f]{6}:[a-z]+$/.test(s)) return s;
  if (s.startsWith('data:image/')) return s.length < 600_000 ? s : DEFAULT_ICON;
  return s.slice(0, 16) || DEFAULT_ICON;
}

function validFolder(cwd) {
  if (!cwd) return 'Choose a working folder.';
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return `The folder "${cwd}" does not exist.`;
  return null;
}

// Standard bots: reusable templates to add to groups (the folder is the group's).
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
    effortAuto: pick('effortAuto', (v) => v === true), // the coordinator chooses the effort for each task
    duplicable: pick('duplicable', (v) => v === true), // the coordinator can run several copies at once
  };
}

const publicState = () => ({ ...store.getDb(), compactRange: store.COMPACT_LIMIT, status: agents.statusSnapshot() });

function sendState() {
  broadcast({ type: 'state', state: publicState() });
}

// ------------------------------------------------------------ API

app.get('/api/state', (req, res) => res.json(publicState()));

app.post('/api/usage/refresh', async (req, res) => {
  await refreshUsage();
  res.json(getUsage());
});

// Settings that apply to every bot and coordinator, from their next message.
app.patch('/api/settings', (req, res) => {
  const { compactLimit } = req.body || {};
  if (typeof compactLimit !== 'number' || !Number.isFinite(compactLimit)) return res.status(400).json({ error: 'Invalid compact limit.' });
  const { settings } = store.getDb();
  settings.compactLimit = store.cleanCompactLimit(compactLimit);
  store.saveDb();
  sendState();
  res.json(settings);
});

/** Removes a bot from a group: stops its work there; its chat stays on disk in case it is added back. */
function removeMember(group, botId) {
  if (!group.memberIds.includes(botId)) return;
  agents.stopChat(store.memberChatId(group.id, botId));
  group.memberIds = group.memberIds.filter((id) => id !== botId);
}

/** Puts the bot in exactly the given groups (from the bot dialog). */
function setBotGroups(bot, groupIds) {
  if (!Array.isArray(groupIds)) return;
  const want = new Set(groupIds);
  for (const g of store.getDb().groups) {
    if (want.has(g.id) && !g.memberIds.includes(bot.id)) g.memberIds.push(bot.id);
    else if (!want.has(g.id)) removeMember(g, bot.id);
  }
}

const BOT_DEFAULTS = { icon: DEFAULT_ICON, description: '', instructions: '', model: '', permissionMode: 'ask', effortAuto: false, duplicable: false };

app.post('/api/bots', (req, res) => {
  const f = botFields(req.body, BOT_DEFAULTS);
  if (!f.name) return res.status(400).json({ error: 'A name is required.' });
  if (store.findBotByName(f.name)) return res.status(400).json({ error: 'A bot with this name already exists.' });
  const bot = { id: store.newId('b'), ...f, createdAt: Date.now() };
  store.getDb().bots.push(bot);
  setBotGroups(bot, req.body.groupIds);
  store.saveDb();
  sendState();
  res.json(bot);
});

app.patch('/api/bots/:id', (req, res) => {
  const bot = store.findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found.' });
  const f = botFields(req.body, bot);
  if (!f.name) return res.status(400).json({ error: 'A name is required.' });
  const same = store.findBotByName(f.name);
  if (same && same.id !== bot.id) return res.status(400).json({ error: 'A bot with this name already exists.' });
  Object.assign(bot, f);
  setBotGroups(bot, req.body.groupIds);
  store.saveDb();
  sendState();
  res.json(bot);
});

app.delete('/api/bots/:id', (req, res) => {
  const db = store.getDb();
  const bot = store.findBot(req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot not found.' });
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
    coordinatorName: pick('coordinatorName', (v) => clean(v, 60) || 'Coordinator'),
    cwd: pick('cwd', cleanPath),
    model: pick('model', (v) => (MODELS.includes(v) ? v : '')),
    permissionMode: pick('permissionMode', (v) => (MODES.includes(v) ? v : 'ask')),
    effort: body.effort !== undefined ? (EFFORTS.includes(body.effort) ? body.effort : '') : (existing.effort ?? 'high'),
    memberIds: pick('memberIds', (v) => (Array.isArray(v) ? [...new Set(v)].filter((id) => store.findBot(id)) : [])) ?? [],
  };
}

app.post('/api/groups', (req, res) => {
  const f = groupFields(req.body, { ...BOT_DEFAULTS, coordinatorName: 'Coordinator', cwd: '', memberIds: [] });
  if (!f.name) return res.status(400).json({ error: 'A name is required.' });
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
  if (!group) return res.status(404).json({ error: 'Group not found.' });
  const f = groupFields(req.body, group);
  if (!f.name) return res.status(400).json({ error: 'A name is required.' });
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
  if (!group) return res.status(404).json({ error: 'Group not found.' });
  agents.stopGroup(group);
  db.groups = db.groups.filter((g) => g.id !== group.id);
  store.deleteChat(group.id);
  for (const id of group.memberIds) store.deleteChat(store.memberChatId(group.id, id));
  store.saveDb();
  sendState();
  res.json({ ok: true });
});

// Order in the sidebar (by dragging): { kind: 'bots' | 'groups', ids: [...] }.
app.post('/api/order', (req, res) => {
  const { kind, ids } = req.body || {};
  if (!['bots', 'groups'].includes(kind) || !Array.isArray(ids)) return res.status(400).json({ error: 'Invalid order.' });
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
  if (!store.resolveChat(req.params.id)) return res.status(404).json({ error: 'Chat not found.' });
  res.json(store.getMessages(req.params.id));
});

app.post('/api/chats/:id/messages', (req, res) => {
  const r = store.resolveChat(req.params.id);
  if (!r) return res.status(404).json({ error: 'Chat not found.' });
  const text = clean(req.body.text, 100_000);
  if (!text) return res.status(400).json({ error: 'Empty message.' });
  if (r.bot) agents.sendToMember(r.group.id, r.bot.id, text);
  else agents.sendToGroup(r.group.id, text);
  res.json({ ok: true });
});

app.post('/api/chats/:id/stop', (req, res) => {
  agents.stopChat(req.params.id);
  res.json({ ok: true });
});

app.post('/api/chats/:id/reset', (req, res) => {
  if (!store.resolveChat(req.params.id)) return res.status(404).json({ error: 'Chat not found.' });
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
wss.on('error', () => {}); // repeats errors from `server` (e.g. port in use), already handled in listen()

function broadcast(event) {
  const data = JSON.stringify(event);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
}
agents.setBroadcast(broadcast);
setUsageBroadcast(broadcast);
setModelsBroadcast(broadcast);

wss.on('connection', (ws, req) => {
  // Only accept pages served by this server.
  const origin = req.headers.origin || '';
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return ws.close();
  ws.send(JSON.stringify({ type: 'models', models: getModels() }));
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
 * Starts the server. With fallbackToRandom, if the port is in use it picks a free one.
 * Returns { url, port }.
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
