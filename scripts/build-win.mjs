// Crea l'installatore Windows (dist/ClaudeBot-Setup-<versione>.exe).
// Compila in una cartella temporanea fuori da iCloud e copia nel progetto solo l'installatore.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, Platform, Arch } from 'electron-builder';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(os.tmpdir(), 'claudebot-build');
const DIST = path.join(ROOT, 'dist');

fs.rmSync(OUT, { recursive: true, force: true });

await build({
  projectDir: ROOT,
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  config: {
    appId: 'com.claudebot.app',
    productName: 'ClaudeBot',
    executableName: 'ClaudeBot',
    copyright: 'ClaudeBot',
    directories: { output: OUT, buildResources: 'build' },
    files: ['electron/**', 'lib/**', 'public/**', 'build/icon.png', 'package.json'],
    // l'SDK avvia il suo claude.exe: dentro un archivio asar Windows non potrebbe eseguirlo
    asar: false,
    npmRebuild: false,
    win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: 'build/icon.png' },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'ClaudeBot',
      runAfterFinish: true,
      deleteAppDataOnUninstall: false,
      artifactName: 'ClaudeBot-Setup-${version}.${ext}',
    },
  },
});

fs.mkdirSync(DIST, { recursive: true });
const setups = fs.readdirSync(OUT).filter((f) => /^ClaudeBot-Setup-.*\.exe$/.test(f));
for (const f of setups) fs.copyFileSync(path.join(OUT, f), path.join(DIST, f));
console.log(`\nInstallatore pronto: ${setups.map((f) => path.join(DIST, f)).join(', ')}`);
console.log(`(file intermedi in ${OUT}, si possono cancellare)`);
