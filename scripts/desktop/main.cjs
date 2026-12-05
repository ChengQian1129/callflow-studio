const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { isIP } = require('node:net');
const path = require('node:path');
const { createInterface } = require('node:readline');

const APP_NAME = 'Callflow Studio';
const ORIGIN = 'http://127.0.0.1:18740';
const APP_LOCALE = 'en-US';
app.commandLine.appendSwitch('lang', APP_LOCALE);
const WEB_PREFERENCES = {
  preload: path.join(__dirname, 'preload.cjs'),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  devTools: false,
};

let mainWindow;
let backend;
let quitting = false;
let failed = false;

function parseUrl(value) {
  if (typeof value !== 'string') return null;
  try { return new URL(value); } catch { return null; }
}

function isStudioUrl(value) {
  const url = parseUrl(value);
  return Boolean(url && url.origin === ORIGIN && !url.username && !url.password);
}

function externalLink(value) {
  const url = parseUrl(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || isIP(host) || /\.(localhost|local|internal|home\.arpa)$/i.test(host)) return null;
  return url.href;
}

function allowStudioWindows(_event, contents) {
  contents.on('will-attach-webview', event => event.preventDefault());
  for (const name of ['will-frame-navigate', 'will-navigate', 'will-redirect']) {
    contents.on(name, (event, details) => {
      if (!isStudioUrl(event.url ?? details?.url ?? details)) event.preventDefault();
    });
  }
  contents.setWindowOpenHandler(({ url, postBody }) => {
    if (isStudioUrl(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: WEB_PREFERENCES } };
    }
    const link = !postBody && isStudioUrl(contents.getURL()) && externalLink(url);
    if (link) void shell.openExternal(link).catch(() => {});
    return { action: 'deny' };
  });
}

function showLaunchError(message) {
  if (quitting || failed) return;
  failed = true;
  void app.whenReady().then(() => dialog.showMessageBox({
    title: APP_NAME,
    type: 'error',
    message: 'Could not open Callflow Studio',
    detail: message,
    buttons: ['Close Studio'],
  })).finally(() => app.quit());
}

function dataDirectory(defaultData) {
  const index = process.argv.indexOf('--data-dir');
  if (index === -1) return defaultData;
  const requested = process.argv[index + 1];
  if (!requested || !path.isAbsolute(requested)) throw new Error('Use an absolute path after --data-dir.');
  return path.resolve(requested);
}

function launchBackend(dataPath) {
  const root = path.join(path.dirname(process.execPath), 'studio');
  const child = spawn(path.join(root, 'python', 'python.exe'),
    ['-I', '-B', '-u', path.join(root, 'start.py'), '--desktop', '--data-dir', dataPath],
    { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  backend = child;
  child.stdin.on('error', () => {});

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Studio did not start within 45 seconds. Close Studio and try again.')), 45000);
    let ready = false;
    const fail = error => {
      clearTimeout(timer);
      if (ready) showLaunchError(error.message);
      else reject(error);
    };

    child.once('error', () => fail(new Error('The bundled Studio service could not be started. Extract the entire package and try again.')));
    child.once('close', () => {
      backend = null;
      fail(new Error('The Studio service stopped. Open Callflow Studio again to continue.'));
    });
    const messages = createInterface({ input: child.stdout, crlfDelay: Infinity });
    messages.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.type === 'error' && typeof message.message === 'string') {
        fail(new Error(message.message.slice(0, 1200)));
        return;
      }
      if (ready || message?.type !== 'ready') return;
      const url = parseUrl(message.url);
      if (!url || !isStudioUrl(message.url) || url.pathname !== '/_studio/start' || url.search || !/^#[\w-]+$/.test(url.hash)) {
        fail(new Error('The Studio service returned an invalid startup address.'));
        return;
      }
      ready = true;
      clearTimeout(timer);
      resolve(url.href);
    });
  });
}

function createMainWindow(url) {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 1440,
    height: 900,
    show: false,
    autoHideMenuBar: true,
    webPreferences: WEB_PREFERENCES,
  });
  mainWindow = win;
  win.on('closed', () => {
    mainWindow = null;
    if (!quitting) app.quit();
  });
  win.on('page-title-updated', event => event.preventDefault());
  win.once('ready-to-show', () => win.show());
  return win.loadURL(url).catch(() => {
    if (!win.isDestroyed()) showLaunchError('The Studio page could not be opened. Close Studio and try again.');
  });
}

async function start() {
  app.setName(APP_NAME);
  app.setAppUserModelId('Callflow.Studio');
  const defaultData = path.join(app.getPath('home'), 'AppData', 'Local', 'CallflowStudio');
  const localData = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'CallflowStudio') : defaultData;
  const dataPath = dataDirectory(localData);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const profile = path.join(dataPath, 'desktop-profile');
  mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.enableSandbox();
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('web-contents-created', allowStudioWindows);
  ipcMain.on('callflow:primary-window', event => {
    const frame = event.senderFrame;
    event.returnValue = event.sender === mainWindow?.webContents && !!frame && !frame.parent && isStudioUrl(frame.url);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!backend) {
      quitting = true;
      return;
    }
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const child = backend;
    const timer = setTimeout(() => child.kill(), 5000);
    child.once('close', () => {
      clearTimeout(timer);
      app.quit();
    });
    child.stdin.end();
  });

  await app.whenReady();
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'editMenu' }, { role: 'windowMenu' }]));
  const studioSession = session.defaultSession;
  studioSession.setUserAgent(studioSession.getUserAgent(), `${APP_LOCALE},en`);
  studioSession.setPermissionCheckHandler((_contents, permission, origin) =>
    permission === 'clipboard-sanitized-write' && isStudioUrl(origin));
  studioSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(permission === 'clipboard-sanitized-write' && isStudioUrl(details.requestingUrl)));
  await studioSession.setProxy({ mode: 'direct' });
  const url = await launchBackend(dataPath);
  if (!quitting && !failed) await createMainWindow(url);
}

start().catch(error => showLaunchError(error.message));
