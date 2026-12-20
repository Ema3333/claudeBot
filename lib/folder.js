// Finestra nativa per scegliere una cartella (Windows: PowerShell + WinForms; macOS: osascript; Linux: zenity).
import { execFile } from 'node:child_process';

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: false, encoding: 'utf8', timeout: 10 * 60 * 1000 }, (err, stdout) => {
      resolve(err ? null : stdout.trim() || null);
    });
  });
}

// Nel programma desktop (Electron) si usa la finestra nativa del programma stesso.
let customPicker = null;
export const setFolderPicker = (fn) => (customPicker = fn);

export function pickFolder(initial = '') {
  if (customPicker) return customPicker(initial);
  if (process.platform === 'win32') {
    const safe = String(initial).replace(/'/g, "''");
    const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'Scegli la cartella di lavoro'
$d.ShowNewFolderButton = $true
if ('${safe}' -and (Test-Path '${safe}')) { $d.SelectedPath = '${safe}' }
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }`;
    return run('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  }
  if (process.platform === 'darwin') {
    return run('osascript', ['-e', 'POSIX path of (choose folder with prompt "Scegli la cartella di lavoro")']);
  }
  return run('zenity', ['--file-selection', '--directory', '--title=Scegli la cartella di lavoro']);
}
