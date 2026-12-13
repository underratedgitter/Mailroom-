// Electron shell: runs the Mailroom server inside this process on loopback
// and shows it in a window. Nothing here talks to the network.
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { join } from 'node:path';
import { isAppUrl, isExternalUrl, pickPort, PREFERRED_PORT, startMailroom } from './launch.mjs';

const appRoot = app.isPackaged ? join(process.resourcesPath, 'mailroom') : join(import.meta.dirname, 'stage', 'mailroom');

/** @type {BrowserWindow | null} */
let win = null;
let serverStarted = false;
let stopping = false;

function openExternal(url) {
  if (isExternalUrl(url)) shell.openExternal(url);
}

function openWindow(origin) {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Mailroom',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url, origin)) return;
    event.preventDefault();
    openExternal(url);
  });
  win.on('closed', () => { win = null; });
  win.loadURL(`${origin}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });

  app.on('window-all-closed', () => app.quit());

  // The server stops a running campaign cleanly on SIGTERM and then exits the
  // process, so quitting hands over to that instead of cutting a send short.
  app.on('before-quit', (event) => {
    if (!serverStarted || stopping) return;
    stopping = true;
    event.preventDefault();
    process.emit('SIGTERM');
  });

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    try {
      const port = await pickPort(PREFERRED_PORT);
      const origin = await startMailroom({ appRoot, stateDir: join(app.getPath('userData'), 'workspace'), port });
      serverStarted = true;
      openWindow(origin);
    } catch (err) {
      dialog.showErrorBox('Mailroom could not start', err instanceof Error ? err.message : String(err));
      app.exit(1);
    }
  });
}
