// Modalità browser: avvia ClaudeBot e lo apre nel browser predefinito.
// Per il programma Windows vero e proprio usa "npm run app" o l'installatore (vedi README).
import { exec } from 'node:child_process';
import { startServer, flushAll } from './lib/server.js';

const { url } = await startServer({ port: Number(process.env.PORT) || 3777 });
console.log(`\n  ClaudeBot è pronto: ${url}\n  (chiudi questa finestra o premi Ctrl+C per fermarlo)\n`);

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
