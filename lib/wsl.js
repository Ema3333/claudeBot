// Stops the Linux processes an agent launched inside WSL. Closing wsl.exe on the Windows side can leave
// them running, so every turn carries a tag in its environment, which WSL passes on and children inherit.
import { execFile } from 'node:child_process';

const TAG = 'CLAUDEBOT_TURN';

/** Environment variables that tag everything launched in a turn, also inside WSL. */
export const turnEnv = (turnId) => ({
  [TAG]: turnId,
  WSLENV: [process.env.WSLENV, `${TAG}/u`].filter(Boolean).join(':'),
});

const wsl = (args, encoding) =>
  new Promise((resolve) => {
    execFile('wsl.exe', args, { encoding, windowsHide: true, timeout: 15_000 }, (err, out) => resolve(err ? '' : out));
  });

// Asks the tagged processes to close, then forces those still there after a second. The tag is passed
// as an argument, not in the environment, so the script never finds itself.
const SCRIPT = `
tagged() { grep -lazxF "${TAG}=$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; }
p=$(tagged "$1"); [ -z "$p" ] && exit 0
kill $p 2>/dev/null; sleep 1
p=$(tagged "$1"); [ -n "$p" ] && kill -9 $p 2>/dev/null
exit 0`;

/** Stops what is left of a turn in the WSL distributions already running (it never starts one). */
export async function stopWslProcesses(turnId) {
  if (process.platform !== 'win32') return;
  const running = (await wsl(['--list', '--running', '--quiet'], 'utf16le')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  await Promise.all(running.map((distro) => wsl(['-d', distro, '-e', 'sh', '-c', SCRIPT, 'sh', turnId], 'utf8')));
}
