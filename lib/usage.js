// Utilizzo del piano Claude (finestra di 5 ore, settimana, limiti per modello).
// Legge gli stessi dati del comando /usage di Claude Code tramite l'SDK, senza mandare messaggi al modello.
// Nota: nell'SDK questo metodo è ancora sperimentale; se cambia, la barra mostra "non disponibile".
import { query } from '@anthropic-ai/claude-agent-sdk';
import { engineOptions } from './engine.js';

let broadcast = () => {};
export const setUsageBroadcast = (fn) => (broadcast = fn);

let current = { available: false, loading: true, windows: [], plan: null, updatedAt: null, error: null };
let inFlight = null;
let soonTimer = null;

export const getUsage = () => current;

function normalize(u) {
  const rl = u?.rate_limits;
  const windows = [];
  const add = (key, label, w) => {
    if (!w || w.utilization == null) return;
    windows.push({
      key,
      label,
      pct: Math.max(0, Math.min(100, Number(w.utilization_precise ?? w.utilization))),
      resetsAt: w.resets_at || null,
    });
  };
  if (rl) {
    add('five_hour', 'Sessione · 5 ore', rl.five_hour);
    add('seven_day', 'Settimana', rl.seven_day);
    add('seven_day_opus', 'Settimana · Opus', rl.seven_day_opus);
    add('seven_day_sonnet', 'Settimana · Sonnet', rl.seven_day_sonnet);
    for (const m of rl.model_scoped || []) add(`model_${m.display_name}`, `Settimana · ${m.display_name}`, m);
  }
  return {
    available: Boolean(u?.rate_limits_available && windows.length),
    loading: false,
    plan: u?.subscription_type || null,
    windows,
    updatedAt: Date.now(),
    error: u?.rate_limits_available === false ? 'I limiti del piano non si applicano a questo accesso (es. chiave API).' : null,
  };
}

async function readUsage() {
  const engine = await engineOptions();
  let release;
  const idle = new Promise((r) => (release = r));
  async function* noPrompt() {
    await idle; // nessun messaggio: serve solo il canale di controllo
  }
  const q = query({ prompt: noPrompt(), options: { ...engine, settingSources: [] } });
  try {
    const call = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof call !== 'function') throw new Error('Questa versione dell\'SDK non fornisce i dati di utilizzo.');
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Tempo scaduto')), 30_000));
    return await Promise.race([call.call(q, { skipBehaviors: true }), timeout]);
  } finally {
    release();
    try {
      q.close();
    } catch {}
  }
}

export function refreshUsage() {
  if (inFlight) return inFlight;
  inFlight = readUsage()
    .then((u) => {
      current = normalize(u);
    })
    .catch((err) => {
      current = { ...current, loading: false, error: err?.message || String(err), updatedAt: Date.now() };
    })
    .finally(() => {
      inFlight = null;
      broadcast({ type: 'usage', usage: current });
    });
  return inFlight;
}

/** Aggiorna a breve (dopo un turno o un avviso di limite), raggruppando le richieste ravvicinate. */
export function refreshUsageSoon(ms = 4000) {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(refreshUsage, ms);
}

export function startUsagePolling(everyMs = 90_000) {
  refreshUsage();
  setInterval(refreshUsage, everyMs).unref();
}
