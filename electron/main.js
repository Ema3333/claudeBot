// ClaudeBot come programma desktop (Electron): avvia il server locale dentro il programma
// e lo mostra in una finestra propria, con icona, barra del titolo scura e notifiche di Windows.
import { app, BrowserWindow, dialog, nativeTheme, shell, Menu } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'build', 'icon.png');
const PREFERRED_PORT = 47777; // porta fissa: così la pagina ricorda la chat aperta tra un avvio e l'altro

app.setAppUserModelId('com.claudebot.app'); // necessario per le notifiche di Windows
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let quitting = false;
  let server = null;

  // ---- dati: nella cartella dell'utente (es. %APPDATA%\ClaudeBot\data), mai nella cartella del programma
  const dataDir = process.env.CLAUDEBOT_DATA || path.join(app.getPath('userData'), 'data');
  if (!process.env.CLAUDEBOT_DATA && !fs.existsSync(dataDir)) {
    // al primo avvio porta con sé i bot creati con la versione da browser, se ci sono
    const old = path.join(ROOT, 'data');
    if (fs.existsSync(path.join(old, 'db.json'))) fs.cpSync(old, dataDir, { recursive: true });
  }
  process.env.CLAUDEBOT_DATA = dataDir;

  // ---- posizione e dimensioni della finestra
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

    // i link esterni si aprono nel browser, la finestra resta sull'app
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

    // F5 ricarica, Ctrl+Maiusc+I strumenti per sviluppatori, Ctrl +/- zoom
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

    // chiusura: se qualche bot sta lavorando, chiede conferma
    win.on('close', async (e) => {
      saveBounds();
      if (quitting || !server?.isBusy()) return;
      e.preventDefault();
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Chiudi comunque', 'Annulla'],
        defaultId: 1,
        cancelId: 1,
        title: 'ClaudeBot',
        message: 'Alcuni bot stanno ancora lavorando.',
        detail: 'Se chiudi ClaudeBot il loro lavoro viene interrotto.',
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
      // import dinamico: CLAUDEBOT_DATA deve essere già impostata quando si carica lo store
      const mod = await import('../lib/server.js');
      const folder = await import('../lib/folder.js');
      folder.setFolderPicker(async (initial) => {
        const r = await dialog.showOpenDialog(win, {
          title: 'Scegli la cartella di lavoro',
          defaultPath: initial && fs.existsSync(initial) ? initial : undefined,
          properties: ['openDirectory', 'createDirectory'],
        });
        return r.canceled ? null : r.filePaths[0];
      });
      const { url } = await mod.startServer({ port: PREFERRED_PORT, fallbackToRandom: true });
      server = { url, isBusy: mod.isBusy, stopAll: mod.stopAll, flushAll: mod.flushAll };
      await createWindow();
    } catch (err) {
      dialog.showErrorBox('ClaudeBot non si è avviato', String(err?.stack || err));
      app.quit();
    }
  });
}
