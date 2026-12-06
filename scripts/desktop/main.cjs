const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const { isIP } = require('node:net');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { openAISettings } = require('./ai-settings.cjs');
const { createWorkspaceStore } = require('./workspace.cjs');

const APP_NAME = 'Callflow Studio';
const ORIGIN = 'http://127.0.0.1:18740';
const APP_LOCALE = 'en-US';
const INTEGRATED_TITLE_BAR = process.platform === 'win32';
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
let restartArgs;

function parseUrl(value) {
  if (typeof value !== 'string') return null;
  try { return new URL(value); } catch { return null; }
}

function isStudioUrl(value) {
  const url = parseUrl(value);
  return Boolean(url && url.origin === ORIGIN && !url.username && !url.password);
}

function isPrimaryStudioFrame(event) {
  const frame = event.senderFrame;
  return event.sender === mainWindow?.webContents && !!frame && !frame.parent && isStudioUrl(frame.url);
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

function dataOverride() {
  const index = process.argv.indexOf('--data-dir');
  if (index === -1) return null;
  const requested = process.argv[index + 1];
  if (!requested || !path.isAbsolute(requested)) throw new Error('Use an absolute path after --data-dir.');
  return path.resolve(requested);
}

async function chooseFolder(store, parent, defaultPath) {
  const options = { title: 'Open Project Folder', defaultPath, buttonLabel: 'Open Project Folder',
    properties: ['openDirectory', 'createDirectory'] };
  const selected = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
  return selected.canceled ? null : store.locate(selected.filePaths[0]);
}

async function startupWorkspace(store) {
  try {
    const remembered = store.rememberedFolder();
    return remembered ? store.prepare(store.locate(remembered)) : store.defaultWorkspace;
  } catch (error) {
    await app.whenReady();
    const { response } = await dialog.showMessageBox({
      title: APP_NAME, type: 'warning', message: 'The last project folder could not be opened', detail: error.message,
      buttons: ['Choose Project Folder…', 'Open Default Workspace', 'Close Studio'], cancelId: 2,
    });
    if (response === 2) return null;
    const workspace = response === 0 ? await chooseFolder(store, null, app.getPath('documents')) : store.defaultWorkspace;
    if (workspace) store.remember(store.prepare(workspace).folder);
    return workspace;
  }
}

function restartStudio(args = []) {
  if (quitting || !mainWindow) return;
  restartArgs = args;
  mainWindow.webContents.session.flushStorageData();
  mainWindow.close();
}

function createApplicationMenu(store, workspace, override) {
  let actionInProgress = false;
  const run = action => async () => {
    if (actionInProgress || quitting || !mainWindow) return;
    actionInProgress = true;
    try {
      await action(mainWindow);
    } catch (error) {
      if (mainWindow && !mainWindow.isDestroyed()) await dialog.showMessageBox(mainWindow, {
        title: APP_NAME, type: 'error', message: 'Could not complete the action', detail: error.message,
      });
    } finally {
      actionInProgress = false;
    }
  };
  const switchProject = async (parent, selected) => {
    if (!selected || path.relative(workspace.dataPath, selected.dataPath) === '') return;
    const { response } = await dialog.showMessageBox(parent, {
      title: APP_NAME, type: 'question', message: 'Open this project in Callflow Studio?',
      detail: selected.folder + '\n\nStudio will reopen with this project. You can return to your current project from the File menu.',
      buttons: ['Open Project', 'Cancel'], cancelId: 1, defaultId: 0,
    });
    if (response !== 0 || quitting) return;
    store.remember(store.prepare(selected).folder);
    restartStudio();
  };
  return Menu.buildFromTemplate([
    { label: '&File', submenu: [
      { label: 'Current Project…', click: run(parent => dialog.showMessageBox(parent, {
        title: APP_NAME, message: 'Current project folder', detail: workspace.folder, buttons: ['OK'],
      })) },
      { label: 'Open Project Folder…', accelerator: 'CommandOrControl+Shift+O', click: run(async parent => {
        await switchProject(parent, await chooseFolder(store, parent, workspace.folder));
      }) },
      { label: 'Open Default Workspace…', enabled: path.relative(workspace.dataPath, store.defaultWorkspace.dataPath) !== '',
        click: run(parent => switchProject(parent, store.defaultWorkspace)) },
      { type: 'separator' },
      { label: 'Configure AI…', click: run(async parent => {
        if (await openAISettings(parent, workspace.dataPath)) {
          restartStudio(override ? ['--data-dir', override] : []);
        }
      }) },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]);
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
    autoHideMenuBar: INTEGRATED_TITLE_BAR,
    ...(INTEGRATED_TITLE_BAR && {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#343d4a', height: 64 },
      minWidth: 520,
    }),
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
  const override = dataOverride();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  const store = createWorkspaceStore(localData, path.dirname(process.execPath));
  const workspace = override ? { folder: override, dataPath: override } : await startupWorkspace(store);
  if (!workspace) {
    app.quit();
    return;
  }
  const profile = path.join(workspace.dataPath, 'desktop-profile');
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
    event.returnValue = isPrimaryStudioFrame(event);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!backend) {
      quitting = true;
      if (restartArgs) {
        app.relaunch({ args: restartArgs });
        restartArgs = undefined;
      }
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
  const applicationMenu = createApplicationMenu(store, workspace, override);
  Menu.setApplicationMenu(applicationMenu);
  if (INTEGRATED_TITLE_BAR) {
    const fileMenu = applicationMenu.items[0].submenu;
    ipcMain.on('callflow:open-file-menu', (event, x, y) => {
      if (!isPrimaryStudioFrame(event) || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const zoom = mainWindow.webContents.getZoomFactor();
      fileMenu.popup({ window: mainWindow, x: Math.round(x * zoom), y: Math.round(y * zoom) });
    });
  }
  const studioSession = session.defaultSession;
  studioSession.setUserAgent(studioSession.getUserAgent(), `${APP_LOCALE},en`);
  studioSession.setPermissionCheckHandler((_contents, permission, origin) =>
    permission === 'clipboard-sanitized-write' && isStudioUrl(origin));
  studioSession.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(permission === 'clipboard-sanitized-write' && isStudioUrl(details.requestingUrl)));
  await studioSession.setProxy({ mode: 'direct' });
  const url = await launchBackend(workspace.dataPath);
  if (!quitting && !failed) await createMainWindow(url);
}

start().catch(error => showLaunchError(error.message));
