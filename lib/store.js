// Persistenza su file JSON: data/db.json per bot e gruppi, data/chats/<id>.json per i messaggi.
// I bot sono "standard": modelli riutilizzabili senza cartella né chat propria. Le chat esistono
// solo dentro i gruppi: quella del coordinatore (id del gruppo) e una per ogni membro ("<gruppo>~<bot>").
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve(process.env.CLAUDEBOT_DATA || 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(CHATS_DIR, { recursive: true });

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const db = readJson(DB_FILE, { bots: [], groups: [] });
db.bots ??= [];
db.groups ??= [];

// Versione 1 → 2: i bot non hanno più cartella né conversazione propria (le vecchie chat restano su disco).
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

// ---- Chat dei membri di un gruppo ----
export const memberChatId = (groupId, botId) => `${groupId}~${botId}`;

/** Da un id di chat ricava { group } (coordinatore) o { group, bot } (membro); null se non esiste. */
export function resolveChat(chatId) {
  const [gid, bid] = String(chatId).split('~');
  const group = findGroup(gid);
  if (!group) return null;
  if (bid === undefined) return { group };
  const bot = findBot(bid);
  if (!bot || !group.memberIds.includes(bid)) return null;
  return { group, bot };
}

// ---- Messaggi delle chat (cache in memoria + salvataggio ritardato) ----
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

// Scrive tutto subito (alla chiusura del processo).
export function flushAll() {
  clearTimeout(saveTimer);
  writeJsonAtomic(DB_FILE, db);
  for (const [chatId, timer] of chatTimers) {
    clearTimeout(timer);
    writeJsonAtomic(chatFile(chatId), getMessages(chatId));
  }
  chatTimers.clear();
}
