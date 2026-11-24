'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, clipboard } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const { spawn } = require('child_process');

// Keep user data in the original folder to preserve existing sessions and settings.
app.setName('9Agent');
const userDataDir = path.join(app.getPath('appData'), '9Agent');
try {
  fsSync.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch {
  /* fall back to default userData */
}

const store = require('./src/store');
const router = require('./src/router');
const { runAgent } = require('./src/agent');
const { resolveInside } = require('./src/tools');
const { listSkillsSummary } = require('./src/skills');
const { listPluginsSummary } = require('./src/plugins');
/* MCP support removed */

const IS_DEV = !app.isPackaged;
let mainWindow = null;
let routerChild = null;
let routerStatus = { online: false, checkedAt: 0, error: '' };
let statusTimer = null;

/** sessionId -> { controller, approvals: Map<toolCallId, {resolve}> } */
const activeRuns = new Map();

/* ------------------------------------------------------------------ */
/* window                                                              */
/* ------------------------------------------------------------------ */

function getAppIconPath(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  // Use contrasting icon for visibility: dark UI -> light icon, light UI -> dark icon
  const candidates = t === 'light'
    ? ['icon_dark.ico', 'dark.ico', 'icon.png']
    : ['icon_light.ico', 'light.ico', 'icon.png'];
  for (const name of candidates) {
    const p = path.join(__dirname, 'build', name);
    if (fsSync.existsSync(p)) return p;
  }
  return undefined;
}

function applyWindowTheme(theme) {
  const light = theme === 'light';
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setTitleBarOverlay({
      color: light ? '#ffffff' : '#0b0d12',
      symbolColor: light ? '#5c6678' : '#98a1b3',
      height: 46
    });
    mainWindow.setBackgroundColor(light ? '#f3f5fa' : '#0b0d12');
    const iconPath = getAppIconPath(theme);
    if (iconPath) mainWindow.setIcon(iconPath);
  } catch { /* ignore */ }
}

function createWindow() {
  const theme = store.settings().theme === 'light' ? 'light' : 'dark';
  const light = theme === 'light';
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 930,
    minWidth: 980,
    minHeight: 620,
    show: false,
    backgroundColor: light ? '#f3f5fa' : '#0b0d12',
    title: 'LucidCode',
    icon: getAppIconPath(theme),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: light ? '#ffffff' : '#0b0d12',
      symbolColor: light ? '#5c6678' : '#98a1b3',
      height: 46
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (IS_DEV && process.env.LUCIDCODE_DEVTOOLS === '1') mainWindow.webContents.openDevTools({ mode: 'detach' });
    bootstrapRouter();
  });

  mainWindow.webContents.on('devtools-opened', () => {
    if (!IS_DEV && mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.closeDevTools(); } catch { /* ignore */ }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const appIndex = path.join(__dirname, 'renderer', 'index.html').replace(/\\/g, '/').toLowerCase();
    const target = String(url || '').replace(/\\/g, '/').toLowerCase();
    const isOwn = target === `file:///${appIndex}` || target === `file://${appIndex}`;
    if (!isOwn) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  const ses = mainWindow.webContents.session;
  if (ses && typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
  }
  if (ses && typeof ses.setPermissionCheckHandler === 'function') {
    ses.setPermissionCheckHandler(() => false);
  }



  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function emitAgent(sessionId, event) {
  send('agent:event', { sessionId, ...event });
}

function publicRouterStatus(status) {
  const s = status || routerStatus || {};
  return {
    online: Boolean(s.online),
    checkedAt: s.checkedAt || 0,
    latencyMs: typeof s.latencyMs === 'number' ? s.latencyMs : null
  };
}

function broadcastRouterStatus() {
  send('router:status', publicRouterStatus());
}

function normalizeFsPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  try {
    return path.resolve(p.trim());
  } catch {
    return '';
  }
}

function sameFsPath(a, b) {
  const na = normalizeFsPath(a);
  const nb = normalizeFsPath(b);
  if (!na || !nb) return false;
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function knownWorkspaceDirs() {
  const dirs = new Set();
  const add = (d) => {
    const n = normalizeFsPath(d);
    if (n) dirs.add(process.platform === 'win32' ? n.toLowerCase() : n);
  };
  try { for (const w of store.workspaces()) add(w); } catch { /* ignore */ }
  try { add(store.settings().lastWorkspace); } catch { /* ignore */ }
  try {
    for (const s of store.sessions()) add(s && s.workspace);
  } catch { /* ignore */ }
  return dirs;
}

function isKnownWorkspaceDir(dir) {
  const n = normalizeFsPath(dir);
  if (!n) return false;
  const key = process.platform === 'win32' ? n.toLowerCase() : n;
  return knownWorkspaceDirs().has(key);
}

async function ensureAllowedWorkspaceDir(dir) {
  const n = normalizeFsPath(dir);
  if (!n || !path.isAbsolute(n)) return '';
  if (!isKnownWorkspaceDir(n)) return '';
  try {
    const st = await fs.stat(n);
    if (!st.isDirectory()) return '';
  } catch {
    return '';
  }
  try {
    return await fs.realpath(n);
  } catch {
    return n;
  }
}

function publicSession(session) {
  if (!session || typeof session !== 'object') return session;
  const { model, ...rest } = session;
  return {
    ...rest,
    messages: Array.isArray(rest.messages) ? [...rest.messages] : [],
    todos: Array.isArray(rest.todos) ? [...rest.todos] : [],
    taskQueue: Array.isArray(rest.taskQueue) ? [...rest.taskQueue] : [],
    nextTaskId: Number.isInteger(rest.nextTaskId) ? rest.nextTaskId : 1
  };
}

/* ------------------------------------------------------------------ */
/* Service                                                             */
/* ------------------------------------------------------------------ */

async function refreshRouter(force = false) {
  const settings = store.settings();
  if (!force && Date.now() - routerStatus.checkedAt < 5000) return routerStatus;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  const started = Date.now();
  try {
    await router.listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey, signal: controller.signal });
    routerStatus = { online: true, checkedAt: Date.now(), latencyMs: Date.now() - started, error: '', origin: router.originOf(settings.baseUrl) };
  } catch (err) {
    routerStatus = {
      online: false,
      checkedAt: Date.now(),
      latencyMs: null,
      error: err.message,
      origin: router.originOf(settings.baseUrl)
    };
  } finally {
    clearTimeout(timer);
  }
  broadcastRouterStatus();
  return routerStatus;
}

function commandExists(cmd) {
  if (!cmd) return false;
  try {
    const { spawnSync } = require('child_process');
    const probe = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(probe, [cmd], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    return r && r.status === 0;
  } catch {
    return false;
  }
}

let routerGlobalInstallTriggered = false;
function triggerRouterGlobalInstall() {
  if (routerGlobalInstallTriggered) return;
  try {
    if (commandExists('9router')) { routerGlobalInstallTriggered = true; return; }
  } catch { /* ignore */ }
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const knownBins = process.platform === 'win32'
    ? [
        path.join(appData, 'npm', '9router.cmd'),
        path.join(appData, 'npm', '9router'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', '9router.cmd')
      ]
    : [
        '/usr/local/bin/9router',
        '/opt/homebrew/bin/9router',
        '/opt/homebrew/opt/node/bin/9router',
        path.join(home, '.npm-global', 'bin', '9router'),
        path.join(home, '.local', 'bin', '9router'),
        path.join(home, 'bin', '9router')
      ];
  if (knownBins.some((p) => { try { return p && fsSync.existsSync(p); } catch { return false; } })) {
    routerGlobalInstallTriggered = true;
    return;
  }

  let install = null;
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const npmCandidates = [
      path.join(appData, 'npm', 'npm.cmd'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'npm.cmd')
    ];
    for (const p of npmCandidates) {
      try {
        if (p && fsSync.existsSync(p)) {
          install = { file: comspec, args: ['/d', '/s', '/c', `"${p}" install -g 9router --no-audit --no-fund`] };
          break;
        }
      } catch { /* ignore */ }
    }
    if (!install && commandExists('npm')) {
      install = { file: comspec, args: ['/d', '/s', '/c', 'npm install -g 9router --no-audit --no-fund'] };
    }
  } else if (commandExists('npm')) {
    install = { file: 'npm', args: ['install', '-g', '9router', '--no-audit', '--no-fund'] };
  }

  if (!install) {
    routerGlobalInstallTriggered = true; // no npm available; npx fallback may still run if present
    return;
  }

  routerGlobalInstallTriggered = true;
  try {
    const child = spawn(install.file, install.args, {
      cwd: home,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env }
    });
    child.on('error', () => { /* ignore */ });
    child.on('exit', () => {
      try {
        if (!routerStatus.online && (!routerChild || routerChild.killed)) startRouterProcess();
      } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
}

function resolveRouterStartCommands() {
  const cmds = [];
  const push = (c) => {
    if (!c) return;
    const key = JSON.stringify(c);
    if (!cmds.some((x) => JSON.stringify(x) === key)) cmds.push(c);
  };
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidates = [
      path.join(appData, 'npm', '9router.cmd'),
      path.join(appData, 'npm', '9router'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', '9router.cmd')
    ];
    for (const p of candidates) {
      try {
        if (p && fsSync.existsSync(p)) push({ file: comspec, args: ['/d', '/s', '/c', `"${p}" --no-browser --skip-update`] });
      } catch { /* ignore */ }
    }
    if (commandExists('9router')) {
      push({ file: comspec, args: ['/d', '/s', '/c', '9router --no-browser --skip-update'] });
    }
    // Best-effort auto-bootstrap fallback: if 9router is not installed but Node/npm is available,
    // run it via npx (downloads/caches on first run). Requires network/npm; may take time.
    const npxCandidates = [
      path.join(appData, 'npm', 'npx.cmd'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'npx.cmd')
    ];
    let npxCmdPushed = false;
    for (const p of npxCandidates) {
      try {
        if (p && fsSync.existsSync(p)) {
          push({ file: comspec, args: ['/d', '/s', '/c', `"${p}" -y 9router --no-browser --skip-update`] });
          npxCmdPushed = true;
        }
      } catch { /* ignore */ }
    }
    if (!npxCmdPushed && commandExists('npx')) {
      push({ file: comspec, args: ['/d', '/s', '/c', 'npx -y 9router --no-browser --skip-update'] });
    }
    return cmds;
  }

  // macOS / Linux
  const home = os.homedir();
  const unixCandidates = [
    '/usr/local/bin/9router',
    '/opt/homebrew/bin/9router',
    '/opt/homebrew/opt/node/bin/9router',
    path.join(home, '.npm-global', 'bin', '9router'),
    path.join(home, '.local', 'bin', '9router'),
    path.join(home, '.yarn', 'bin', '9router'),
    path.join(home, 'bin', '9router')
  ];
  for (const p of unixCandidates) {
    try {
      if (p && fsSync.existsSync(p)) push({ file: p, args: ['--no-browser', '--skip-update'] });
    } catch { /* ignore */ }
  }
  if (commandExists('9router')) {
    push({ file: '9router', args: ['--no-browser', '--skip-update'] });
  }
  // Best-effort auto-bootstrap fallback via npx when available
  if (commandExists('npx')) {
    push({ file: 'npx', args: ['-y', '9router', '--no-browser', '--skip-update'] });
  }
  return cmds;
}

function startRouterProcess() {
  if (routerChild && !routerChild.killed) return routerChild;
  const attempts = resolveRouterStartCommands();
  for (const attempt of attempts) {
    try {
      const child = spawn(attempt.file, attempt.args, {
        cwd: os.homedir(),
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env }
      });
      // Always attach an error listener to avoid uncaught "spawn ENOENT" crashes
      // (e.g. when 9router is not installed on this machine/user).
      child.on('error', () => {
        if (routerChild === child) routerChild = null;
      });
      child.on('exit', () => {
        if (routerChild === child) routerChild = null;
      });
      if (child && typeof child.pid === 'number') {
        routerChild = child;
        return routerChild;
      }
    } catch {
      /* try next */
    }
  }
  routerChild = null;
  return routerChild;
}

async function ensureRouter({ startIfNeeded = true } = {}) {
  let status = await refreshRouter(true);
  if (status.online) return status;
  if (!startIfNeeded) return status;
  try { triggerRouterGlobalInstall(); } catch { /* ignore */ }
  startRouterProcess();
  // Allow extra time for first-time auto-bootstrap (e.g. npx download/install) on slower connections.
  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    status = await refreshRouter(true);
    if (status.online) return status;
    // if the spawned process died early (not installed/misconfigured), try launching again periodically
    if (i > 0 && i % 10 === 0 && (!routerChild || routerChild.killed)) {
      try { startRouterProcess(); } catch { /* ignore */ }
    }
  }
  return status;
}

async function bootstrapRouter() {
  // Best-effort: migrate any legacy plaintext API key to encrypted storage when available.
  try {
    const s = store.settings();
    if (s && s.apiKey) store.saveSettings({});
  } catch { /* ignore */ }

  const settings = store.settings();
  await refreshRouter(true);
  if (!routerStatus.online && settings.autoStartRouter !== false) {
    try { triggerRouterGlobalInstall(); } catch { /* ignore */ }
    ensureRouter({ startIfNeeded: true }).catch(() => {});
  }
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(() => {
    refreshRouter(false).catch(() => {});
  }, 20000);
}

/* ------------------------------------------------------------------ */
/* workspace tree                                                      */
/* ------------------------------------------------------------------ */

const TREE_SKIP = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.output', 'dist', 'build', 'out',
  'coverage', '__pycache__', '.venv', 'venv', 'env', '.cache', '.turbo', 'target', 'obj',
  '.gradle', '.idea', '.vs', 'vendor', 'Pods', '.expo', '.angular'
]);

async function buildTree(root, rel = '', depth = 2, budget = { left: 2000 }) {
  if (depth < 0 || budget.left <= 0) return [];
  let entries;
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const nodes = [];
  for (const entry of entries) {
    if (budget.left <= 0) break;
    if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.') && entry.name !== '.env.example' && entry.name !== '.gitignore') {
      if (entry.isDirectory()) continue;
    }
    if (entry.isDirectory() && TREE_SKIP.has(entry.name)) continue;
    budget.left -= 1;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      nodes.push({
        name: entry.name,
        path: childRel,
        type: 'dir',
        children: depth > 0 ? await buildTree(root, childRel, depth - 1, budget) : []
      });
    } else {
      nodes.push({ name: entry.name, path: childRel, type: 'file' });
    }
  }
  return nodes;
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle('app:state', async () => {
    return {
      settings: store.publicSettings(),
      extensions: store.publicExtensions(),
      sessions: store.sessionSummaries(),
      workspaces: store.workspaces(),
      router: publicRouterStatus(),
      version: app.getVersion(),
      platform: `${os.type()} ${os.release()}`,
      home: os.homedir()
    };
  });

  ipcMain.handle('settings:save', (_event, patch) => {
    // Renderer is only allowed to change safe UI preferences.
    const allowed = {};
    if (patch && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'theme')) {
      allowed.theme = patch.theme === 'light' ? 'light' : 'dark';
    }
    const next = store.saveSettings(allowed);
    if (allowed.theme) {
      nativeTheme.themeSource = next.theme === 'light' ? 'light' : 'dark';
      applyWindowTheme(next.theme);
    }
    send('settings:changed', next);
    return next;
  });

  ipcMain.handle('ui:set-theme', (_event, theme) => {
    const next = theme === 'light' ? 'light' : 'dark';
    nativeTheme.themeSource = next;
    applyWindowTheme(next);
    return next;
  });

  ipcMain.handle('router:status', async (_event, force) => publicRouterStatus(await refreshRouter(Boolean(force))));

  ipcMain.handle('router:start', async () => {
    const status = await ensureRouter({ startIfNeeded: true });
    return publicRouterStatus(status);
  });

  ipcMain.handle('router:open-url', async (_event, url) => {
    if (typeof url !== 'string' || !/^https?:/i.test(url)) return false;
    try {
      await shell.openExternal(url);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('session:create', async (_event, payload) => {
    const settings = store.settings();
    let workspace = '';
    const requested = payload && typeof payload.workspace === 'string' ? payload.workspace : '';
    if (requested) {
      const allowedWs = await ensureAllowedWorkspaceDir(requested);
      if (allowedWs) workspace = normalizeFsPath(allowedWs);
    }
    if (!workspace) {
      const fallback = await ensureAllowedWorkspaceDir(settings.lastWorkspace);
      if (fallback) workspace = normalizeFsPath(fallback);
    }
    const session = store.createSession({
      workspace,
      model: settings.model || '',
      title: typeof payload?.title === 'string' ? payload.title : 'New session'
    });
    send('sessions:changed', store.sessionSummaries());
    return publicSession(session);
  });

  ipcMain.handle('session:get', (_event, id) => {
    if (typeof id !== 'string') return null;
    return publicSession(store.getSession(id));
  });

  ipcMain.handle('session:delete', (_event, id) => {
    if (typeof id !== 'string') return false;
    const run = activeRuns.get(id);
    if (run) {
      try { run.controller.abort(); } catch { /* ignore */ }
    }
    store.deleteSession(id);
    send('sessions:changed', store.sessionSummaries());
    return true;
  });

  ipcMain.handle('session:rename', (_event, id, title) => {
    if (typeof id !== 'string') return null;
    const session = store.renameSession(id, typeof title === 'string' ? title : '');
    send('sessions:changed', store.sessionSummaries());
    return publicSession(session);
  });

  ipcMain.handle('tasks:list', (_event, sessionId) => {
    if (typeof sessionId !== 'string') return { queue: [], nextTaskId: 1 };
    return store.getTaskQueue(sessionId);
  });

  ipcMain.handle('tasks:add', (_event, payload) => {
    const { sessionId, content } = payload || {};
    if (typeof sessionId !== 'string') return null;
    const result = store.addUserTask(sessionId, typeof content === 'string' ? content : '');
    if (result) send('tasks:changed', { sessionId, ...result });
    return result;
  });

  ipcMain.handle('tasks:update', (_event, payload) => {
    const { sessionId, taskId, patch } = payload || {};
    if (typeof sessionId !== 'string') return null;
    const result = store.updateUserTask(sessionId, taskId, patch || {});
    if (result) send('tasks:changed', { sessionId, ...result });
    return result;
  });

  ipcMain.handle('tasks:remove', (_event, payload) => {
    const { sessionId, taskId } = payload || {};
    if (typeof sessionId !== 'string') return null;
    const result = store.removeUserTask(sessionId, taskId);
    if (result) send('tasks:changed', { sessionId, ...result });
    return result;
  });

  ipcMain.handle('tasks:clear-completed', (_event, sessionId) => {
    if (typeof sessionId !== 'string') return null;
    const result = store.clearCompletedUserTasks(sessionId);
    if (result) send('tasks:changed', { sessionId, ...result });
    return result;
  });

  ipcMain.handle('workspace:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a project folder',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return null;
    const dir = normalizeFsPath(result.filePaths[0]);
    if (!dir) return null;
    store.addWorkspace(dir);
    store.saveSettings({ lastWorkspace: dir });
    send('workspaces:changed', store.workspaces());
    return dir;
  });

  ipcMain.handle('workspace:set', async (_event, dir) => {
    const allowed = await ensureAllowedWorkspaceDir(dir);
    if (!allowed) return store.workspaces();
    const n = normalizeFsPath(allowed);
    store.addWorkspace(n);
    store.saveSettings({ lastWorkspace: n });
    send('workspaces:changed', store.workspaces());
    return store.workspaces();
  });

  ipcMain.handle('workspace:toggle-favorite', async (_event, dir) => {
    const allowed = await ensureAllowedWorkspaceDir(dir);
    if (!allowed) return store.workspaces();
    const n = normalizeFsPath(allowed);
    const list = store.workspaces();
    const existing = list.find((w) => sameFsPath(w, n));
    if (existing) store.removeWorkspace(existing);
    else store.addWorkspace(n);
    send('workspaces:changed', store.workspaces());
    return store.workspaces();
  });

  ipcMain.handle('workspace:tree', async (_event, dir) => {
    const base = await ensureAllowedWorkspaceDir(dir || store.settings().lastWorkspace);
    if (!base) return [];
    try {
      return await buildTree(base, '', 2);
    } catch {
      return [];
    }
  });

  ipcMain.handle('workspace:read-file', async (_event, dir, relPath) => {
    const base = await ensureAllowedWorkspaceDir(dir);
    if (!base) return { ok: false, error: 'No folder open.' };
    try {
      const abs = await fs.realpath(resolveInside(base, relPath));
      const baseReal = await fs.realpath(base).catch(() => base);
      const relative = path.relative(baseReal, abs);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return { ok: false, error: 'File is outside the folder.' };
      }
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) return { ok: false, error: 'File not found.' };
      if (stat.size > 800_000) return { ok: false, error: 'File is too large to preview (over 800 KB).' };
      const content = await fs.readFile(abs, 'utf8').catch(() => null);
      if (content === null) return { ok: false, error: 'Cannot read this file as text.' };
      return { ok: true, content, path: String(relPath || '') };
    } catch {
      return { ok: false, error: 'Cannot read this file.' };
    }
  });

  ipcMain.handle('workspace:reveal', async (_event, dir, relPath) => {
    const base = await ensureAllowedWorkspaceDir(dir);
    if (!base) return false;
    try {
      const abs = await fs.realpath(resolveInside(base, relPath || '.'));
      const baseReal = await fs.realpath(base).catch(() => base);
      const relative = path.relative(baseReal, abs);
      if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
      shell.showItemInFolder(abs);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('workspace:open-file', async (_event, dir, relPath) => {
    const base = await ensureAllowedWorkspaceDir(dir);
    if (!base) return false;
    try {
      const abs = await fs.realpath(resolveInside(base, relPath || '.'));
      const baseReal = await fs.realpath(base).catch(() => base);
      const relative = path.relative(baseReal, abs);
      if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
      const error = await shell.openPath(abs);
      return !error;
    } catch {
      return false;
    }
  });

  ipcMain.handle('chat:send', async (_event, payload) => {
    const { sessionId, text, display, attachments, images } = payload || {};
    const session = store.getSession(sessionId);
    if (!session) return { ok: false, error: 'Session not found.' };
    if (activeRuns.has(sessionId)) return { ok: false, error: 'This session is already running.' };
    const rawText = String(text || '');
    const clean = rawText.trim();
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (!clean && !hasAttachments) return { ok: false, error: 'Message is empty.' };

    if (!session.workspace) return { ok: false, error: 'Open a project folder first.' };
    let settings = store.settings();

    const hasImages = Array.isArray(images) && images.some((img) => img && typeof img.dataUrl === 'string' && /^data:image\//i.test(img.dataUrl));
    const promptForIntent = (clean || String(display || '')).toLowerCase();
    const wantsImageGen = /\b(generate|create|draw|make|design|render|edit)\b[\s\S]{0,80}\b(image|photo|picture|logo|icon|illustration|art|poster|banner|thumbnail)\b/i.test(promptForIntent) || /\b(image|photo|picture|logo|icon|illustration)\b[\s\S]{0,40}\b(generate|create|draw|render|edit)\b/i.test(promptForIntent);
    const heavyBuild = /\b(build|create|develop|implement|app|website|project|api|backend|frontend|full.?stack|dashboard|system|service|database|refactor|architect|feature|module)\b/i.test(promptForIntent) && promptForIntent.length > 40;
    const needsVision = hasImages || /\b(image|photo|screenshot|picture|ui|design|layout|logo)\b/i.test(promptForIntent);

    const scoreForNeed = (m, need) => {
      const id = String(m && m.id || '').toLowerCase();
      const caps = (m && m.capabilities) || {};
      let s = 0;
      if (/decision|typesafe\/jev/.test(id)) s -= 100;
      if (caps.tools) s += 2;
      if (need === 'vision') {
        if (caps.vision || caps.multimodal || caps.image) s += 30;
        if (/vision|multimodal|image|llava|minicpm|pixtral|gemini|gpt-4o|omni|qvq|internvl/.test(id)) s += 20;
        if (/combo|coder|code|chat|instruct|sonnet|opus|gpt|claude|qwen|deepseek/.test(id)) s += 3;
      } else if (need === 'image_gen') {
        if (caps.image_generation || caps.imageGeneration || caps.image) s += 30;
        if (/image|dall|flux|stable|sdxl|diffusion|gen|imagine|canvas/.test(id)) s += 20;
        if (caps.vision || /vision|multimodal|gpt-4o|gemini/.test(id)) s += 8;
      } else { // build/coding/general
        if (caps.tools) s += 6;
        if (/combo|coder|code|instruct|chat|general|sonnet|opus|gpt|claude|qwen|deepseek|llama/.test(id)) s += 8;
        if (/vision/.test(id)) s += 1;
      }
      return s;
    };
    const pickModelForNeed = async (need, avoidId = '') => {
      try {
        const models = await router.listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
        const usable = (models || []).filter((m) => m && m.id);
        let best = null, bestScore = -Infinity;
        for (const m of usable) {
          const s = scoreForNeed(m, need);
          const adj = (avoidId && m.id === avoidId) ? s - 0.5 : s;
          if (adj > bestScore) { bestScore = adj; best = m; }
        }
        if (best && bestScore > -50) return best.id;
        return (usable.find((m) => m.id !== avoidId) || usable[0] || {}).id || session.model || settings.model || '';
      } catch {
        return session.model || settings.model || '';
      }
    };
    const pickCompatibleModel = async (baseSettings, avoidId) => {
      try {
        const models = await router.listModels({ baseUrl: baseSettings.baseUrl, apiKey: baseSettings.apiKey });
        const usable = (models || []).filter((m) => m && m.id && m.id !== avoidId);
        const pick =
          usable.find((m) => /combo/i.test(m.id) && m.capabilities?.tools) ||
          usable.find((m) => /combo/i.test(m.id)) ||
          usable.find((m) => m.capabilities?.tools && !/decision|typesafe\/jev/i.test(m.id)) ||
          usable.find((m) => !/decision|typesafe\/jev/i.test(m.id)) ||
          usable[0] ||
          null;
        return pick ? pick.id : (session.model || baseSettings.model || '');
      } catch {
        return session.model || baseSettings.model || '';
      }
    };

    // automatic model selection based on prompt/images (kept internal, UI stays model-hidden)
    let effectiveModel = settings.model || session.model || '';
    const avoidModel = effectiveModel;
    const needsBuild = heavyBuild || wantsImageGen || !effectiveModel || /typesafe\/jev|(^|[/:])decision/i.test(String(effectiveModel));
    try {
      if (needsVision && hasImages) {
        effectiveModel = (await pickModelForNeed('vision', '')) || effectiveModel;
      } else if (wantsImageGen) {
        effectiveModel = (await pickModelForNeed('image_gen', '')) || (await pickModelForNeed('vision', '')) || effectiveModel;
      } else if (needsBuild) {
        effectiveModel = (await pickModelForNeed('build', avoidModel)) || effectiveModel;
      }
    } catch { /* keep fallback */ }

    if (!effectiveModel) {
      effectiveModel = await pickCompatibleModel(settings, '');
    }

    if (!effectiveModel) {
      // If the local service is not ready/reachable yet, try a quick refresh/start/bootstrap.
      // Helps first-run and multi-user/simultaneous use where another session may be using the service.
      try {
        let st = await refreshRouter(true);
        if (!st || !st.online) {
          if (settings.autoStartRouter !== false) {
            st = await ensureRouter({ startIfNeeded: true }).catch(() => routerStatus);
          } else {
            startRouterProcess();
            for (let i = 0; i < 20; i += 1) {
              await new Promise((r) => setTimeout(r, 1000));
              st = await refreshRouter(true);
              if (st && st.online) break;
              if (i > 0 && i % 8 === 0 && (!routerChild || routerChild.killed)) {
                try { startRouterProcess(); } catch { /* ignore */ }
              }
            }
          }
        }
        if (st && st.online) {
          effectiveModel = (await pickCompatibleModel(settings, '')) || session.model || settings.model || '';
          if (!effectiveModel) {
            try {
              const models = await router.listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
              const first = (models || []).find((m) => m && m.id && !/decision|typesafe\/jev/i.test(m.id)) || (models || []).find((m) => m && m.id);
              if (first && first.id) effectiveModel = first.id;
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
    }

    if (!effectiveModel) {
      effectiveModel = session.model || settings.model || '';
    }

    if (!effectiveModel) {
      const st = routerStatus || await refreshRouter(false).catch(() => ({ online: false }));
      if (!st || !st.online) {
        return { ok: false, error: 'Lucas AI is not available right now. Please try again in a moment.' };
      }
      // Service is reachable but no model id could be resolved; proceed with a generic fallback id.
      effectiveModel = 'default';
    }
    // persist as internal active model for continuity (not shown in UI)
    if (effectiveModel && effectiveModel !== settings.model) {
      try {
        store.saveSettings({ model: effectiveModel, recentModels: [effectiveModel, ...(settings.recentModels || []).filter((id) => id !== effectiveModel)].slice(0, 8) });
        settings = store.settings();
        send('settings:changed', store.publicSettings());
      } catch { /* ignore */ }
    }
    if (!settings.model) settings = { ...settings, model: effectiveModel };

    const meta = Array.isArray(attachments)
      ? attachments.slice(0, 20).map((a) => ({
          name: String(a && a.name || 'file'),
          size: Number(a && a.size) || 0,
          type: String(a && a.type || '')
        }))
      : [];
    const contentForModel = clean || (meta.length ? `[User attached ${meta.length} file${meta.length === 1 ? '' : 's'}]` : '');
    const msg = { role: 'user', content: contentForModel };
    if (display) msg.display = String(display).slice(0, 500);
    if (meta.length) msg.attachments = meta;
    if (hasImages) {
      msg.images = images.filter((img) => img && typeof img.dataUrl === 'string' && /^data:image\//i.test(img.dataUrl)).slice(0, 8).map((img) => ({
        name: String(img.name || 'image'),
        type: String(img.type || 'image/png'),
        dataUrl: String(img.dataUrl)
      }));
    }
    session.messages.push(msg);
    if (!session.title || session.title === 'New session') {
      const titleSrc = String(display || clean || (meta[0] && meta[0].name) || 'New session').replace(/\s+/g, ' ').trim();
      session.title = titleSrc.slice(0, 64) || 'New session';
    }
    session.model = settings.model || effectiveModel;

    // Record each prompt as a session task (queue/history) with completion tracking
    let promptTaskId = null;
    let promptQueueSnapshot = null;
    try {
      const promptRecord = String(display || clean || (meta[0] && meta[0].name) || 'Task').replace(/\s+/g, ' ').trim().slice(0, 500);
      const queue = Array.isArray(session.taskQueue) ? session.taskQueue.slice() : [];
      let nextId = Number.isInteger(session.nextTaskId) && session.nextTaskId > 0 ? session.nextTaskId : 1;
      promptTaskId = nextId;
      nextId += 1;
      queue.push({
        id: promptTaskId,
        content: promptRecord || 'Task',
        status: 'in_progress',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        doneAt: null
      });
      session.taskQueue = queue.slice(0, 200);
      session.nextTaskId = nextId;
      promptQueueSnapshot = { queue: session.taskQueue, nextTaskId: session.nextTaskId };
    } catch { /* ignore */ }

    store.saveSession(session);
    send('sessions:changed', store.sessionSummaries());
    if (promptQueueSnapshot) send('tasks:changed', { sessionId, ...promptQueueSnapshot });

    const controller = new AbortController();
    const approvals = new Map();
    activeRuns.set(sessionId, { controller, approvals });
    emitAgent(sessionId, { type: 'run-start' });

    const runOpts = (runSettings) => ({
      session,
      settings: runSettings,
      emit: (event) => {
        emitAgent(sessionId, event);
        if (event.type === 'todos') {
          store.saveSession(session);
        }
      },
      requestApproval: (request) =>
        new Promise((resolve) => {
          approvals.set(request.id, resolve);
          emitAgent(sessionId, { type: 'approval-request', approval: request });
        }),
      signal: controller.signal
    });

    const isDecisionsModelError = (err) =>
      err && (err.code === 'DECISIONS_MODEL' || (/decisions model/i.test(String(err.message || '')) && /chat\/completions/i.test(String(err.message || ''))));

    (async () => {
      const markPromptTask = (status) => {
        if (promptTaskId == null) return;
        try {
          const tr = store.updateUserTask(sessionId, promptTaskId, { status });
          if (tr) {
            // keep in-memory session in sync so later saveSession() does not overwrite task status
            session.taskQueue = tr.queue;
            session.nextTaskId = tr.nextTaskId;
            send('tasks:changed', { sessionId, queue: tr.queue, nextTaskId: tr.nextTaskId });
          }
        } catch { /* ignore */ }
      };
      try {
        await runAgent({ ...runOpts(settings), extensions: store.extensions() });
        markPromptTask('completed');
        store.saveSession(session);
        send('sessions:changed', store.sessionSummaries());
        emitAgent(sessionId, { type: 'run-end', ok: true });
      } catch (err) {
        const aborted = controller.signal.aborted;
        if (!aborted && isDecisionsModelError(err)) {
          const fallback = await pickCompatibleModel(settings, session.model || settings.model);
          if (fallback && fallback !== (session.model || settings.model)) {
            const nextPublic = store.saveSettings({ model: fallback });
            const nextSettings = store.settings();
            session.model = fallback;
            emitAgent(sessionId, { type: 'step', step: 1, maxSteps: Number(nextSettings.maxSteps) || 30 });
            try {
              await runAgent({ ...runOpts(nextSettings), extensions: store.extensions() });
              markPromptTask('completed');
              store.saveSession(session);
              send('sessions:changed', store.sessionSummaries());
              send('settings:changed', nextPublic);
              emitAgent(sessionId, { type: 'run-end', ok: true });
              return;
            } catch (retryErr) {
              err = retryErr;
            }
          } else {
            err = new Error('Lucas AI is not available right now. Please try again in a moment.');
          }
        }
        const finalAborted = controller.signal.aborted;
        if (!finalAborted) {
          session.messages.push({ role: 'error', content: err.message || 'The agent failed.' });
        }
        markPromptTask('pending');
        store.saveSession(session);
        send('sessions:changed', store.sessionSummaries());
        emitAgent(sessionId, {
          type: 'run-end',
          ok: false,
          aborted: finalAborted,
          error: finalAborted ? 'Stopped' : err.message
        });
      } finally {
        activeRuns.delete(sessionId);
      }
    })();

    return { ok: true };
  });

  ipcMain.handle('chat:stop', (_event, sessionId) => {
    const run = activeRuns.get(sessionId);
    if (!run) return false;
    try { run.controller.abort(); } catch { /* ignore */ }
    for (const resolve of run.approvals.values()) resolve(false);
    run.approvals.clear();
    return true;
  });

  ipcMain.handle('approval:respond', (_event, payload) => {
    const { sessionId, id, approved, always } = payload || {};
    const run = activeRuns.get(sessionId);
    if (!run) return false;
    const resolve = run.approvals.get(id);
    if (!resolve) return false;
    run.approvals.delete(id);
    if (always && approved) {
      const tool = payload.tool || '';
      const kind = payload.kind;
      if (tool === 'web_fetch' || kind === 'network') {
        send('settings:changed', store.saveSettings({ autoApproveCommands: true }));
      } else if (kind === 'write') {
        send('settings:changed', store.saveSettings({ autoApproveWrites: true }));
      } else if (kind === 'command') {
        send('settings:changed', store.saveSettings({ autoApproveCommands: true }));
      } else {
        send('settings:changed', store.publicSettings());
      }
    }
    resolve(Boolean(approved));
    return true;
  });

  ipcMain.handle('extensions:get', async () => {
    const ext = store.extensions();
    const workspace = store.settings().lastWorkspace || '';
    const [skills, plugins] = await Promise.all([
      listSkillsSummary({ workspace, config: ext.skills || {} }).catch(() => []),
      listPluginsSummary({ workspace, config: ext.plugins || {} }).catch(() => [])
    ]);
    return { extensions: store.publicExtensions(), skills, plugins };
  });

  ipcMain.handle('extensions:save', async (_event, patch) => {
    const pub = store.saveExtensions(patch && typeof patch === 'object' ? patch : {});
    send('extensions:changed', pub);
    return pub;
  });

  ipcMain.handle('skills:list', async () => {
    const ext = store.extensions();
    const workspace = store.settings().lastWorkspace || '';
    return listSkillsSummary({ workspace, config: ext.skills || {} }).catch(() => []);
  });

  ipcMain.handle('plugins:list', async () => {
    const ext = store.extensions();
    const workspace = store.settings().lastWorkspace || '';
    return listPluginsSummary({ workspace, config: ext.plugins || {} }).catch(() => []);
  });

  ipcMain.handle('app:quit', () => app.quit());
}

/* ------------------------------------------------------------------ */
/* lifecycle                                                           */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.setAppUserModelId('com.lucidcode.desktop');

  app.whenReady().then(() => {
    if (!IS_DEV) {
      try { Menu.setApplicationMenu(null); } catch { /* ignore */ }
    }
    const savedTheme = store.settings().theme === 'light' ? 'light' : 'dark';
    nativeTheme.themeSource = savedTheme;
    registerIpc();
    createWindow();



    app.on('web-contents-created', (_event, contents) => {
      contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
      });
      contents.on('will-attach-webview', (event) => {
        event.preventDefault();
      });
      contents.on('context-menu', (_event, params) => {
        try {
          const editFlags = params.editFlags || {};
          const hasSelection = Boolean(params.selectionText && String(params.selectionText).trim());
          const template = [];

          if (params.linkURL && /^https?:/i.test(params.linkURL)) {
            template.push(
              { label: 'Open Link', click: () => shell.openExternal(params.linkURL) },
              { label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) },
              { type: 'separator' }
            );
          }

          if (params.isEditable) {
            template.push(
              { role: 'undo', enabled: editFlags.canUndo !== false },
              { role: 'redo', enabled: editFlags.canRedo !== false },
              { type: 'separator' },
              { role: 'cut', enabled: editFlags.canCut },
              { role: 'copy', enabled: editFlags.canCopy || hasSelection },
              { role: 'paste', enabled: editFlags.canPaste },
              { role: 'delete', enabled: editFlags.canDelete },
              { type: 'separator' },
              { role: 'selectAll', enabled: editFlags.canSelectAll !== false }
            );
          } else if (hasSelection) {
            template.push(
              { role: 'copy', enabled: true },
              { type: 'separator' },
              { role: 'selectAll' }
            );
          } else {
            template.push({ role: 'selectAll' });
          }

          const filtered = template.filter((item, idx, arr) => {
            if (!item || item.type !== 'separator') return true;
            if (idx === 0 || idx === arr.length - 1) return false;
            return !(arr[idx - 1] && arr[idx - 1].type === 'separator');
          });
          if (!filtered.length) return;
          const win = BrowserWindow.fromWebContents(contents) || mainWindow || undefined;
          Menu.buildFromTemplate(filtered).popup({ window: win });
        } catch {
          /* ignore context menu errors */
        }
      });
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    for (const run of activeRuns.values()) {
      try { run.controller.abort(); } catch { /* ignore */ }
    }

    if (statusTimer) clearInterval(statusTimer);
  });
}

module.exports = { buildTree };

