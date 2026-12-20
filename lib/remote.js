// Accesso dal telefono: un secondo server, raggiungibile dalla rete di casa, che si accende solo
// quando l'utente lo attiva dal computer. Ogni telefono deve prima collegarsi con il codice segreto
// (dal QR code o scritto a mano); poi lo ricorda con un cookie.
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import * as store from './store.js';

export const COOKIE = 'claudebot_key';
const DEFAULT_PORT = Number(process.env.CLAUDEBOT_REMOTE_PORT) || 47778;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // senza lettere che si confondono (0/O, 1/I/L)

let server = null; // server http per il telefono, se attivo
let lastError = null;
let handlers = null; // { app, upgrade }

// ---------------------------------------------------------------- impostazioni e codice

function cfg() {
  const s = store.getSettings();
  s.remote ??= {};
  if (!s.remote.code) {
    s.remote.code = newCode();
    store.saveSettings();
  }
  return s.remote;
}

function newCode() {
  const bytes = crypto.randomBytes(12);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

const normalize = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const formatCode = (code) => code.match(/.{1,4}/g).join('-');

export function checkCode(value) {
  const a = Buffer.from(normalize(value));
  const b = Buffer.from(cfg().code);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function readCookie(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

export const isPaired = (req) => checkCode(readCookie(req));

const cookieHeader = (value, maxAge) => `${COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict`;

// ---------------------------------------------------------------- indirizzi del computer

/** Indirizzi IPv4 del computer nella rete locale, i più probabili (Wi-Fi/Ethernet di casa) per primi. */
export function lanAddresses() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      list.push({ name, address: a.address });
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  const virtual = (n) => /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|br-|veth/i.test(n);
  return list.sort((x, y) => virtual(x.name) - virtual(y.name) || rank(x.address) - rank(y.address));
}

// ---------------------------------------------------------------- stato per la finestra "Telefono"

export async function info(clients = 0) {
  const c = cfg();
  const port = server?.address()?.port || DEFAULT_PORT;
  const addresses = lanAddresses().map((a) => ({ ...a, url: `http://${a.address}:${port}` }));
  const main = addresses[0];
  return {
    enabled: Boolean(c.enabled),
    running: Boolean(server?.listening),
    error: lastError,
    port,
    code: formatCode(c.code),
    addresses,
    clients,
    qr: c.enabled && main ? await QRCode.toString(`${main.url}/?k=${c.code}`, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) : null,
  };
}

// ---------------------------------------------------------------- accensione e spegnimento

export function setHandlers(h) {
  handlers = h;
}

function startRemote() {
  if (server) return Promise.resolve();
  const port = DEFAULT_PORT;
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      req.remote = true;
      handlers.app(req, res);
    });
    s.on('upgrade', (req, socket, head) => {
      req.remote = true;
      handlers.upgrade(req, socket, head);
    });
    s.once('error', (err) => {
      lastError =
        err.code === 'EADDRINUSE'
          ? `La porta ${port} è già usata da un altro programma.`
          : `Non riesco ad aprire l'accesso dal telefono: ${err.message}`;
      server = null;
      resolve();
    });
    s.listen(port, '0.0.0.0', () => {
      lastError = null;
      server = s;
      resolve();
    });
  });
}

function stopRemote() {
  if (!server) return;
  server.close();
  server.closeAllConnections?.();
  server = null;
}

/** All'avvio del programma: riaccende l'accesso se era stato lasciato attivo. */
export async function initRemote() {
  if (cfg().enabled) await startRemote();
}

export async function setEnabled(enabled) {
  const c = cfg();
  c.enabled = Boolean(enabled);
  store.saveSettings();
  if (c.enabled) await startRemote();
  else {
    stopRemote();
    lastError = null;
  }
}

/** Nuovo codice: i telefoni già collegati dovranno ricollegarsi. */
export function regenerateCode() {
  cfg().code = newCode();
  store.saveSettings();
}

// ---------------------------------------------------------------- protezione delle richieste dal telefono

const failures = new Map(); // ip -> { count, until }
const MAX_FAILURES = 8;
const LOCK_MS = 10 * 60 * 1000;

function tooManyAttempts(ip) {
  const f = failures.get(ip);
  return f && f.count >= MAX_FAILURES && Date.now() < f.until;
}
function noteFailure(ip) {
  const f = failures.get(ip);
  if (!f || Date.now() > f.until) failures.set(ip, { count: 1, until: Date.now() + LOCK_MS });
  else f.count++;
}

// Possono arrivare senza codice: servono alla pagina di collegamento e all'icona sulla schermata Home.
const PUBLIC_PATHS = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.ico']);

/** Middleware Express: le richieste dal telefono passano solo se il telefono è collegato. */
export function guard(req, res, next) {
  if (!req.remote) return next();

  // Le richieste che cambiano qualcosa devono venire da una pagina di questo stesso indirizzo.
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && origin !== `http://${req.headers.host}`) {
    return res.status(403).json({ error: 'Origine non consentita.' });
  }

  if (isPaired(req)) return next();

  const ip = req.socket.remoteAddress || '';
  if (req.method === 'GET' && req.path === '/' && req.query.k !== undefined) {
    if (!tooManyAttempts(ip) && checkCode(req.query.k)) {
      res.setHeader('Set-Cookie', cookieHeader(cfg().code, 400 * 24 * 3600));
      return res.redirect(302, '/');
    }
    noteFailure(ip);
    return pairPage(res, 'Il codice del QR non è più valido: chiedi quello nuovo dal computer.');
  }
  if (req.method === 'POST' && req.path === '/pair') {
    if (tooManyAttempts(ip)) return pairPage(res, 'Troppi tentativi sbagliati. Riprova tra qualche minuto.');
    if (checkCode(req.body?.code)) {
      res.setHeader('Set-Cookie', cookieHeader(cfg().code, 400 * 24 * 3600));
      return res.redirect(303, '/');
    }
    noteFailure(ip);
    return pairPage(res, 'Codice sbagliato. Controlla quello mostrato sul computer.');
  }
  if (req.method === 'GET' && PUBLIC_PATHS.has(req.path)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Telefono non collegato: ricarica la pagina.' });
  return pairPage(res);
}

/** Richieste solo dal computer (impostazioni dell'accesso remoto, finestra per scegliere cartelle). */
export function localOnly(req, res, next) {
  if (req.remote) return res.status(403).json({ error: 'Si può fare solo dal computer.' });
  next();
}

function pairPage(res, error = '') {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  res.status(error ? 401 : 200).type('html').send(`<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0b0c">
<title>ClaudeBot · Collega il telefono</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 24px;
    background: #0b0b0c; color: #ececee; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 380px; text-align: center; }
  svg { width: 64px; height: 64px; margin-bottom: 14px; }
  h1 { font-size: 24px; margin: 0 0 6px; letter-spacing: -.01em; }
  p { color: #8c8c94; margin: 0 0 22px; font-size: 15px; }
  form { display: flex; flex-direction: column; gap: 12px; }
  input { width: 100%; font: 600 20px/1 ui-monospace, monospace; letter-spacing: .12em; text-align: center; text-transform: uppercase;
    padding: 15px 14px; border-radius: 16px; border: 1px solid #34343a; background: #18181b; color: inherit; outline: none; }
  input:focus { border-color: #5a5a63; }
  button { font: inherit; font-weight: 600; height: 50px; border-radius: 999px; border: none; background: #f4f4f5; color: #0b0b0c; cursor: pointer; }
  .err { color: #f87171; font-size: 14px; margin: 0 0 14px; }
  small { display: block; color: #5d5d64; font-size: 13px; margin-top: 22px; }
</style>
</head>
<body>
<main>
  <svg viewBox="0 0 100 100"><rect x="6" y="6" width="88" height="88" rx="32" fill="#f4f4f5"/><circle cx="36" cy="48" r="7" fill="#0b0b0c"/><circle cx="64" cy="48" r="7" fill="#0b0b0c"/></svg>
  <h1>Collega il telefono</h1>
  <p>Inquadra il QR code nella finestra <b>Telefono</b> di ClaudeBot sul computer, oppure scrivi qui il codice.</p>
  ${error ? `<p class="err">${esc(error)}</p>` : ''}
  <form method="post" action="/pair">
    <input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX" required>
    <button type="submit">Collega</button>
  </form>
  <small>I bot lavorano sul computer: tienilo acceso, con ClaudeBot aperto e sulla stessa rete Wi-Fi del telefono.</small>
</main>
</body>
</html>`);
}
