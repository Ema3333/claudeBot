// Sceglie il motore (claude.exe) con cui lavorano gli agenti.
// "opus", "sonnet"… sono nomi generici: è il motore a tradurli nell'ultima versione che conosce.
// Il Claude Code installato sul PC si aggiorna da solo, quindi usandolo si hanno sempre gli ultimi
// modelli; se manca, non risponde o è più vecchio, si usa quello incluso nell'SDK.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';

const bundledVersion = (() => {
  try {
    const sdk = path.dirname(fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk')));
    return JSON.parse(fs.readFileSync(path.join(sdk, 'package.json'), 'utf8')).claudeCodeVersion || '';
  } catch {
    return '';
  }
})();

const checked = new Map(); // "percorso|data di modifica" -> Promise della versione (si ricontrolla solo se il file cambia)

function versionOf(file, mtime) {
  const key = `${file}|${mtime}`;
  if (!checked.has(key)) {
    const p = new Promise((resolve) => {
      const done = (err, out) => resolve(err ? '' : (/^\d+\.\d+\.\d+/.exec(String(out).trim())?.[0] ?? ''));
      try {
        execFile(file, ['--version'], { timeout: 15_000, windowsHide: true }, done);
      } catch (err) {
        done(err); // un file danneggiato fa fallire subito l'avvio, senza passare dalla callback
      }
    });
    checked.set(key, p);
    p.then((version) => version || checked.delete(key)); // errore forse passeggero: si riprova al prossimo turno
  }
  return checked.get(key);
}

export function isAtLeast(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** Opzioni da aggiungere a query(): il Claude Code del PC se è aggiornato, altrimenti nulla (motore incluso). */
export async function engineOptions() {
  if (!bundledVersion) return {};
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...(process.env.PATH || '').split(path.delimiter)];
  for (const dir of new Set(dirs.filter((d) => path.isAbsolute(d)))) {
    const file = path.join(dir, EXE);
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    const version = await versionOf(file, mtime);
    if (version && isAtLeast(version, bundledVersion)) {
      return { pathToClaudeCodeExecutable: file, settingsDelivery: 'initialize' };
    }
  }
  return {};
}
