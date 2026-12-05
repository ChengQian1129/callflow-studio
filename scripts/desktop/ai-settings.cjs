const { BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');

const channel = 'callflow:save-desktop-ai';

function writeSettings(dataPath, settings) {
  const runtime = path.join(path.dirname(process.execPath), 'studio');
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(runtime, 'python', 'python.exe'), [
      '-I', '-B', path.join(runtime, 'start.py'), '--configure-desktop-ai', '--data-dir', dataPath,
    ], { cwd: runtime, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const deadline = setTimeout(() => child.kill(), 10000);
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(deadline);
      if (code === 0) resolve();
      else reject(new Error('Could not save AI settings.'));
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(settings), 'utf8');
  });
}

function openAISettings(parent, dataPath) {
  const window = new BrowserWindow({
    parent, modal: true, width: 520, height: 410, resizable: false, minimizable: false,
    maximizable: false, autoHideMenuBar: true, title: 'Configure AI', show: false,
    webPreferences: {
      preload: path.join(__dirname, 'ai-settings-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
    },
  });
  window.removeMenu();
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  let saving = false;
  let saved = false;
  ipcMain.handle(channel, async (event, model, key) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || saving || saved) {
      return 'The AI settings window is unavailable.';
    }
    if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(model)) return 'Enter a valid OpenAI model ID.';
    if (typeof key !== 'string' || !/^[!-~]{1,1024}$/.test(key)) return 'Enter an API key without spaces.';
    saving = true;
    try {
      await writeSettings(dataPath, { model, key });
      saved = true;
      window.close();
      return '';
    } catch {
      return 'Could not save AI settings. Check that your Windows profile is writable.';
    } finally {
      saving = false;
    }
  });
  window.on('close', event => { if (saving && !saved) event.preventDefault(); });
  window.once('ready-to-show', () => window.show());
  void window.loadFile(path.join(__dirname, 'ai-settings.html')).catch(() => window.close());
  return new Promise(resolve => window.once('closed', () => {
    ipcMain.removeHandler(channel);
    resolve(saved);
  }));
}

module.exports = { openAISettings };
