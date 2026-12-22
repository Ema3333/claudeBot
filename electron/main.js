// ClaudeBot as a desktop program (Electron): starts the local server inside the program
// and shows it in its own window, with an icon, dark title bar and Windows notifications.
import { app, BrowserWindow, dialog, nativeTheme, shell, Menu } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'build', 'icon.png');
const PREFERRED_PORT = 47777; // fixed port: this way the page remembers the open chat between launches

app.setAppUserModelId('com.claudebot.app'); // required for Windows notifications
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let quitting = false;
  let server = null;

  // ---- data: in the user's folder (e.g. %APPDATA%\ClaudeBot\data), never in the program's folder
  const dataDir = process.env.CLAUDEBOT_DATA || path.join(app.getPath('userData'), 'data');
  if (!process.env.CLAUDEBOT_DATA && !fs.existsSync(dataDir)) {
    // on first launch, bring along the bots created with the browser version, if any
    const old = path.join(ROOT, 'data');
    if (fs.existsSync(path.join(old, 'db.json'))) fs.cpSync(old, dataDir, { recursive: true });
  }
  process.env.CLAUDEBOT_DATA = dataDir;

  // ---- window position and size
  const stateFile = path.join(app.getPath('userData'), 'window.json');
  const loadBounds = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return { width: 1320, height: 860 };
    }
  };
  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
    } catch {}
  };

  async function createWindow() {
    const b = loadBounds();
    win = new BrowserWindow({
      ...b,
      minWidth: 720,
      minHeight: 500,
      show: false,
      title: 'ClaudeBot',
      icon: ICON,
      backgroundColor: '#0b0b0c',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    if (b.maximized) win.maximize();
    win.once('ready-to-show', () => win.show());

    // external links open in the browser, the window stays on the app
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(server.url)) {
        e.preventDefault();
        shell.openExternal(url);
      }
    });

    // F5 reloads, Ctrl+Shift+I opens developer tools, Ctrl +/- zooms
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const ctrl = input.control || input.meta;
      if (input.key === 'F5') win.webContents.reload();
      else if (ctrl && input.shift && input.key.toLowerCase() === 'i') win.webContents.toggleDevTools();
      else if (ctrl && (input.key === '+' || input.key === '=')) win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5);
      else if (ctrl && input.key === '-') win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5);
      else if (ctrl && input.key === '0') win.webContents.setZoomLevel(0);
      else return;
      e.preventDefault();
    });

    // closing: if any bot is working, ask for confirmation
    win.on('close', async (e) => {
      saveBounds();
      if (quitting || !server?.isBusy()) return;
      e.preventDefault();
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Close anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'ClaudeBot',
        message: 'Some bots are still working.',
        detail: 'If you close ClaudeBot, their work will be interrupted.',
      });
      if (response === 0) {
        quitting = true;
        server.stopAll();
        win.close();
      }
    });
    win.on('closed', () => (win = null));

    await win.loadURL(server.url);
  }

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('before-quit', () => {
    quitting = true;
    try {
      server?.flushAll();
    } catch {}
  });
  app.on('window-all-closed', () => app.quit());

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      // dynamic import: CLAUDEBOT_DATA must already be set when the store is loaded
      const mod = await import('../lib/server.js');
      const folder = await import('../lib/folder.js');
      folder.setFolderPicker(async (initial) => {
        const r = await dialog.showOpenDialog(win, {
          title: 'Choose the working folder',
          defaultPath: initial && fs.existsSync(initial) ? initial : undefined,
          properties: ['openDirectory', 'createDirectory'],
        });
        return r.canceled ? null : r.filePaths[0];
      });
      const { url } = await mod.startServer({ port: PREFERRED_PORT, fallbackToRandom: true });
      server = { url, isBusy: mod.isBusy, stopAll: mod.stopAll, flushAll: mod.flushAll };
      await createWindow();
    } catch (err) {
      dialog.showErrorBox('ClaudeBot failed to start', String(err?.stack || err));
      app.quit();
    }
  });
}
