// Creates the Windows installer (dist/ClaudeBot-Setup.exe), overwriting the previous one.
// Builds in a temporary folder outside iCloud and copies only the installer into the project.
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
    // the SDK launches its own claude.exe: inside an asar archive Windows could not run it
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
      artifactName: 'ClaudeBot-Setup.${ext}',
    },
  },
});

fs.mkdirSync(DIST, { recursive: true });
const setups = fs.readdirSync(OUT).filter((f) => f === 'ClaudeBot-Setup.exe');
for (const f of setups) fs.copyFileSync(path.join(OUT, f), path.join(DIST, f));
console.log(`\nInstaller ready: ${setups.map((f) => path.join(DIST, f)).join(', ')}`);
console.log(`(intermediate files in ${OUT}, safe to delete)`);
