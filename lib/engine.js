// Chooses the engine (claude.exe) the agents work with.
// "opus", "sonnet"… are generic names: the engine translates them into the latest version it knows.
// The Claude Code installed on the PC updates itself, so using it always gives the latest
// models; if it is missing, does not respond or is older, the one bundled with the SDK is used.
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

const checked = new Map(); // "path|modification time" -> Promise of the version (rechecked only if the file changes)

function versionOf(file, mtime) {
  const key = `${file}|${mtime}`;
  if (!checked.has(key)) {
    const p = new Promise((resolve) => {
      const done = (err, out) => resolve(err ? '' : (/^\d+\.\d+\.\d+/.exec(String(out).trim())?.[0] ?? ''));
      try {
        execFile(file, ['--version'], { timeout: 15_000, windowsHide: true }, done);
      } catch (err) {
        done(err); // a corrupted file makes the launch fail immediately, without going through the callback
      }
    });
    checked.set(key, p);
    p.then((version) => version || checked.delete(key)); // possibly a transient error: retry on the next turn
  }
  return checked.get(key);
}

export function isAtLeast(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** Options to add to query(): the PC's Claude Code if it is up to date, otherwise nothing (bundled engine). */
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
