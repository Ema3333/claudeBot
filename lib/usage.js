// Claude plan usage (5-hour window, week, per-model limits).
// Reads the same data as Claude Code's /usage command through the SDK, without sending messages to the model.
// Note: this SDK method is still experimental; if it changes, the bar shows "not available".
import { query } from '@anthropic-ai/claude-agent-sdk';
import { engineOptions } from './engine.js';
import { updateModels } from './models.js';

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
    add('five_hour', 'Session · 5 hours', rl.five_hour);
    add('seven_day', 'Week', rl.seven_day);
    add('seven_day_opus', 'Week · Opus', rl.seven_day_opus);
    add('seven_day_sonnet', 'Week · Sonnet', rl.seven_day_sonnet);
    for (const m of rl.model_scoped || []) add(`model_${m.display_name}`, `Week · ${m.display_name}`, m);
  }
  return {
    available: Boolean(u?.rate_limits_available && windows.length),
    loading: false,
    plan: u?.subscription_type || null,
    windows,
    updatedAt: Date.now(),
    error: u?.rate_limits_available === false ? 'Plan limits do not apply to this login (e.g. API key).' : null,
  };
}

async function readUsage() {
  const engine = await engineOptions();
  let release;
  const idle = new Promise((r) => (release = r));
  async function* noPrompt() {
    await idle; // no messages: only the control channel is needed
  }
  const q = query({ prompt: noPrompt(), options: { ...engine, settingSources: [] } });
  try {
    // same channel, so the model versions come for free; if they fail, usage still works
    q.supportedModels().then(updateModels).catch(() => {});
    const call = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof call !== 'function') throw new Error('This version of the SDK does not provide usage data.');
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out')), 30_000));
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

/** Refreshes shortly (after a turn or a limit warning), grouping requests that come close together. */
export function refreshUsageSoon(ms = 4000) {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(refreshUsage, ms);
}

export function startUsagePolling(everyMs = 90_000) {
  refreshUsage();
  setInterval(refreshUsage, everyMs).unref();
}
