// Exact model behind each generic name ("opus" → "claude-opus-5-6"), as reported by the engine.
// Saved to disk, so the versions are shown as soon as the program opens, before the engine answers.
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonAtomic } from './store.js';

const FILE = path.join(DATA_DIR, 'models.json');

let broadcast = () => {};
export const setModelsBroadcast = (fn) => (broadcast = fn);

let models = readJson(FILE, {}); // generic name ('' = Claude Code default) -> exact model id
export const getModels = () => models;

/** Takes the list from the SDK's supportedModels() and tells the pages if something changed. */
export function updateModels(list) {
  const next = {};
  for (const m of list || []) if (m.resolvedModel) next[m.value === 'default' ? '' : m.value] = m.resolvedModel;
  if (!Object.keys(next).length || JSON.stringify(next) === JSON.stringify(models)) return;
  models = next;
  writeJsonAtomic(FILE, models);
  broadcast({ type: 'models', models });
}
