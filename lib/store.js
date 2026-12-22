// Persistence in JSON files: data/db.json for bots and groups, data/chats/<id>.json for messages.
// Bots are "standard": reusable templates with no folder or chat of their own. Chats exist
// only inside groups: the coordinator's (the group id) and one per member ("<group>~<bot>").
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = path.resolve(process.env.CLAUDEBOT_DATA || 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(CHATS_DIR, { recursive: true });

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const db = readJson(DB_FILE, { bots: [], groups: [] });
db.bots ??= [];
db.groups ??= [];

// Tokens at which a conversation is compacted, chosen with the slider in the sidebar.
// The engine does not accept a window under 100k, which compacts at ~67k: hence the minimum.
export const COMPACT_LIMIT = { min: 70_000, max: 960_000, step: 10_000, default: 120_000 };
export function cleanCompactLimit(v) {
  const { min, max, step } = COMPACT_LIMIT;
  const n = typeof v === 'number' && Number.isFinite(v) ? v : COMPACT_LIMIT.default;
  return Math.min(max, Math.max(min, Math.round(n / step) * step));
}
db.settings ??= {};
db.settings.compactLimit = cleanCompactLimit(db.settings.compactLimit);

// Version 1 → 2: bots no longer have their own folder or conversation (old chats stay on disk).
if ((db.version || 1) < 2) {
  for (const b of db.bots) {
    delete b.cwd;
    delete b.sessions;
  }
  for (const g of db.groups) g.memberSessions ??= {};
  db.version = 2;
  setTimeout(() => writeJsonAtomic(DB_FILE, db), 0);
}

let saveTimer = null;
export function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeJsonAtomic(DB_FILE, db), 150);
}

export const getDb = () => db;
export const findBot = (id) => db.bots.find((b) => b.id === id);
export const findGroup = (id) => db.groups.find((g) => g.id === id);
export const findBotByName = (name) => {
  const n = String(name).trim().toLowerCase();
  return db.bots.find((b) => b.name.trim().toLowerCase() === n);
};

// ---- Chats of a group's members ----
export const memberChatId = (groupId, botId) => `${groupId}~${botId}`;

/** From a chat id, returns { group } (coordinator) or { group, bot } (member); null if it does not exist. */
export function resolveChat(chatId) {
  const [gid, bid] = String(chatId).split('~');
  const group = findGroup(gid);
  if (!group) return null;
  if (bid === undefined) return { group };
  const bot = findBot(bid);
  if (!bot || !group.memberIds.includes(bid)) return null;
  return { group, bot };
}

// ---- Chat messages (in-memory cache + delayed save) ----
const chatCache = new Map();
const chatTimers = new Map();

const chatFile = (chatId) => path.join(CHATS_DIR, `${chatId.replace(/[^\w~-]/g, '')}.json`);

export function getMessages(chatId) {
  if (!chatCache.has(chatId)) chatCache.set(chatId, readJson(chatFile(chatId), []));
  return chatCache.get(chatId);
}

export function saveChat(chatId) {
  clearTimeout(chatTimers.get(chatId));
  chatTimers.set(
    chatId,
    setTimeout(() => writeJsonAtomic(chatFile(chatId), getMessages(chatId)), 300),
  );
}

export function clearChat(chatId) {
  chatCache.set(chatId, []);
  saveChat(chatId);
}

export function deleteChat(chatId) {
  chatCache.delete(chatId);
  clearTimeout(chatTimers.get(chatId));
  try {
    fs.unlinkSync(chatFile(chatId));
  } catch {}
}

// Writes everything immediately (when the process exits).
export function flushAll() {
  clearTimeout(saveTimer);
  writeJsonAtomic(DB_FILE, db);
  for (const [chatId, timer] of chatTimers) {
    clearTimeout(timer);
    writeJsonAtomic(chatFile(chatId), getMessages(chatId));
  }
  chatTimers.clear();
}
