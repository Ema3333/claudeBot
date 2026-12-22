// Browser mode: starts ClaudeBot and opens it in the default browser.
// For the actual Windows program use "npm run app" or the installer (see README).
import { exec } from 'node:child_process';
import { startServer, flushAll } from './lib/server.js';

const { url } = await startServer({ port: Number(process.env.PORT) || 3777 });
console.log(`\n  ClaudeBot is ready: ${url}\n  (close this window or press Ctrl+C to stop it)\n`);

if (!process.argv.includes('--no-open')) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    flushAll();
    process.exit(0);
  });
}
