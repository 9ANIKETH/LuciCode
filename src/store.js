'use strict';

const Store = require('electron-store');
const crypto = require('crypto');
const { safeStorage } = require('electron');

const DEFAULT_SETTINGS = {
  baseUrl: 'http://127.0.0.1:20128/v1',
  apiKey: '',
  model: '',
  temperature: 0.4,
  maxSteps: 30,
  autoApproveReads: true,
  autoApproveWrites: false,
  autoApproveCommands: false,
  autoStartRouter: true,
  theme: 'dark',
  recentModels: [],
  lastWorkspace: ''
};

const DEFAULT_EXTENSIONS = {
  skills: { enabled: true, extraPaths: [], disabled: [] },
  plugins: { enabled: true, extraPaths: [], disabled: [] }
};

const SETTING_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

const db = new Store({
  name: 'config',
  defaults: {
    settings: { ...DEFAULT_SETTINGS },
    sessions: [],
    workspaces: [],
    extensions: JSON.parse(JSON.stringify(DEFAULT_EXTENSIONS))
  }
});

const ENC_PREFIX = 'enc:v1:';

function pickKnownSettings(source, base) {
  const out = { ...(base || DEFAULT_SETTINGS) };
  if (!source || typeof source !== 'object') return out;
  for (const key of SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

function canEncrypt() {
  try {
    return safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function encryptSecret(plain) {
  const text = String(plain || '');
  if (!text) return '';
  if (!canEncrypt()) return text;
  try {
    return ENC_PREFIX + safeStorage.encryptString(text).toString('base64');
  } catch {
    return text;
  }
}

function decryptSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (!text.startsWith(ENC_PREFIX)) return text;
  if (!canEncrypt()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(text.slice(ENC_PREFIX.length), 'base64'));
  } catch {
    return '';
  }
}

let migratedApiKey = false;
function migrateApiKeyIfNeeded(rawSettings) {
  if (migratedApiKey) return rawSettings;
  const raw = rawSettings && typeof rawSettings.apiKey === 'string' ? rawSettings.apiKey : '';
  if (!raw || raw.startsWith(ENC_PREFIX)) {
    migratedApiKey = true;
    return rawSettings;
  }
  if (!canEncrypt()) {
    return rawSettings;
  }
  try {
    const encrypted = encryptSecret(raw);
    if (encrypted && encrypted.startsWith(ENC_PREFIX)) {
      const next = { ...(rawSettings || {}), apiKey: encrypted };
      db.set('settings', next);
      migratedApiKey = true;
      return next;
    }
  } catch {
    /* keep plaintext if migration fails */
  }
  migratedApiKey = true;
  return rawSettings;
}

function rawSettings() {
  const stored = db.get('settings') || {};
  const migrated = migrateApiKeyIfNeeded(stored) || stored;
  const picked = pickKnownSettings(migrated, DEFAULT_SETTINGS);
  const migratedKey = migrated && typeof migrated.apiKey === 'string' ? migrated.apiKey : '';
  const storedKey = stored && typeof stored.apiKey === 'string' ? stored.apiKey : '';
  picked.apiKey = migratedKey || storedKey || '';
  return picked;
}

function settings() {
  const s = rawSettings();
  return { ...s, apiKey: decryptSecret(s.apiKey) };
}

function publicSettings() {
  const s = settings();
  const hasApiKey = Boolean(s.apiKey);
  const { apiKey, baseUrl, model, recentModels, autoStartRouter, ...rest } = s;
  return { ...rest, apiKey: '', hasApiKey };
}

function saveSettings(patch) {
  const current = settings();
  const safePatch = pickKnownSettings(patch || {}, current);
  const next = { ...DEFAULT_SETTINGS, ...current, ...safePatch };

  if (patch && Object.prototype.hasOwnProperty.call(patch, 'apiKey')) {
    const incoming = String(patch.apiKey || '').trim();
    if (incoming) {
      next.apiKey = incoming;
    } else {
      next.apiKey = current.apiKey || '';
    }
  } else {
    next.apiKey = current.apiKey || '';
  }

  if (!['light', 'dark'].includes(next.theme)) next.theme = 'dark';
  next.maxSteps = Math.min(Math.max(1, Number(next.maxSteps) || 30), 100);
  const temp = Number(next.temperature);
  next.temperature = Number.isFinite(temp) ? Math.min(Math.max(0, temp), 2) : 0.4;
  if (!Array.isArray(next.recentModels)) next.recentModels = [];
  next.recentModels = next.recentModels.filter((m) => typeof m === 'string' && m).slice(0, 12);
  next.baseUrl = String(next.baseUrl || DEFAULT_SETTINGS.baseUrl).trim() || DEFAULT_SETTINGS.baseUrl;
  next.model = typeof next.model === 'string' ? next.model : '';
  next.lastWorkspace = typeof next.lastWorkspace === 'string' ? next.lastWorkspace : '';

  const toStore = { ...DEFAULT_SETTINGS, ...next };
  toStore.apiKey = encryptSecret(next.apiKey);
  db.set('settings', toStore);
  return publicSettings();
}

function cloneDefaultExtensions() {
  return JSON.parse(JSON.stringify(DEFAULT_EXTENSIONS));
}

function normalizeStringArray(v, max = 50) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x || '').trim()).filter(Boolean).slice(0, max);
}

function extensions() {
  const raw = db.get('extensions');
  const out = cloneDefaultExtensions();
  if (!raw || typeof raw !== 'object') return out;

  // skills
  const sk = raw.skills && typeof raw.skills === 'object' ? raw.skills : {};
  out.skills = {
    enabled: sk.enabled !== false,
    extraPaths: normalizeStringArray(sk.extraPaths, 30),
    disabled: normalizeStringArray(sk.disabled, 500)
  };

  // plugins
  const pl = raw.plugins && typeof raw.plugins === 'object' ? raw.plugins : {};
  out.plugins = {
    enabled: pl.enabled !== false,
    extraPaths: normalizeStringArray(pl.extraPaths, 30),
    disabled: normalizeStringArray(pl.disabled, 500)
  };

  return out;
}

function publicExtensions() {
  const ext = extensions();
  return {
    skills: ext.skills || { enabled: true, extraPaths: [], disabled: [] },
    plugins: ext.plugins || { enabled: true, extraPaths: [], disabled: [] }
  };
}

function saveExtensions(patch) {
  const current = extensions();
  const next = {
    skills: { ...(current.skills || {}), extraPaths: [...(current.skills?.extraPaths || [])], disabled: [...(current.skills?.disabled || [])] },
    plugins: { ...(current.plugins || {}), extraPaths: [...(current.plugins?.extraPaths || [])], disabled: [...(current.plugins?.disabled || [])] }
  };

  if (patch && typeof patch === 'object') {
    if (patch.skills && typeof patch.skills === 'object') {
      if (Object.prototype.hasOwnProperty.call(patch.skills, 'enabled')) next.skills.enabled = patch.skills.enabled !== false;
      if (Object.prototype.hasOwnProperty.call(patch.skills, 'extraPaths')) next.skills.extraPaths = normalizeStringArray(patch.skills.extraPaths, 30);
      if (Object.prototype.hasOwnProperty.call(patch.skills, 'disabled')) next.skills.disabled = normalizeStringArray(patch.skills.disabled, 500);
    }
    if (patch.plugins && typeof patch.plugins === 'object') {
      if (Object.prototype.hasOwnProperty.call(patch.plugins, 'enabled')) next.plugins.enabled = patch.plugins.enabled !== false;
      if (Object.prototype.hasOwnProperty.call(patch.plugins, 'extraPaths')) next.plugins.extraPaths = normalizeStringArray(patch.plugins.extraPaths, 30);
      if (Object.prototype.hasOwnProperty.call(patch.plugins, 'disabled')) next.plugins.disabled = normalizeStringArray(patch.plugins.disabled, 500);
    }
  }

  db.set('extensions', next);
  return publicExtensions();
}

function sessions() {
  return db.get('sessions') || [];
}

function getSession(id) {
  return sessions().find((s) => s.id === id) || null;
}

function createSession({ workspace = '', model = '', title = 'New session' } = {}) {
  const now = Date.now();
  const session = {
    id: 'ses_' + crypto.randomUUID(),
    title,
    workspace,
    model,
    messages: [],
    todos: [],
    taskQueue: [],
    nextTaskId: 1,
    createdAt: now,
    updatedAt: now
  };
  const list = sessions();
  list.unshift(session);
  db.set('sessions', list);
  return session;
}

function sanitizeForStore(value) {
  if (Array.isArray(value)) return value.map(sanitizeForStore);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if ((k === 'dataUrl' || k === 'base64' || k === 'blob') && typeof v === 'string' && v.length > 512) continue;
    if (k === 'images' && Array.isArray(v)) {
      const imgs = v.map((img) => {
        if (!img || typeof img !== 'object') return img;
        const { dataUrl, base64, data, bytes, blob, ...rest } = img;
        return rest;
      }).filter(Boolean);
      if (imgs.length) out[k] = imgs;
      continue;
    }
    out[k] = sanitizeForStore(v);
  }
  return out;
}

function saveSession(session) {
  if (!session || !session.id) return null;
  const list = sessions();
  const idx = list.findIndex((s) => s.id === session.id);
  const now = Date.now();
  const base = {
    ...session,
    id: session.id,
    title: session.title || 'New session',
    workspace: session.workspace || '',
    model: session.model || '',
    createdAt: session.createdAt || now,
    updatedAt: now,
    messages: Array.isArray(session.messages) ? session.messages : [],
    todos: Array.isArray(session.todos) ? session.todos : [],
    taskQueue: Array.isArray(session.taskQueue) ? session.taskQueue : [],
    nextTaskId: Number.isInteger(session.nextTaskId) && session.nextTaskId > 0 ? session.nextTaskId : 1
  };
  const record = sanitizeForStore(base);
  if (idx === -1) list.unshift(record);
  else list[idx] = record;
  db.set('sessions', list);
  return record;
}

function deleteSession(id) {
  const list = sessions().filter((s) => s.id !== id);
  db.set('sessions', list);
  return true;
}

function renameSession(id, title) {
  const list = sessions();
  const session = list.find((s) => s.id === id);
  if (!session) return null;
  session.title = String(title || '').trim().slice(0, 120) || 'Untitled';
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return session;
}

function getTaskQueue(sessionId) {
  const session = getSession(sessionId);
  if (!session) return { queue: [], nextTaskId: 1 };
  const queue = Array.isArray(session.taskQueue) ? session.taskQueue : [];
  const nextTaskId = Number.isInteger(session.nextTaskId) && session.nextTaskId > 0 ? session.nextTaskId : 1;
  return { queue, nextTaskId };
}

function saveTaskQueue(sessionId, queue, nextTaskId) {
  const list = sessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return null;
  session.taskQueue = Array.isArray(queue) ? queue.slice(0, 200) : [];
  if (Number.isInteger(nextTaskId) && nextTaskId > 0) session.nextTaskId = nextTaskId;
  else if (!Number.isInteger(session.nextTaskId) || session.nextTaskId < 1) session.nextTaskId = 1;
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return { queue: session.taskQueue, nextTaskId: session.nextTaskId };
}

function addUserTask(sessionId, content) {
  const text = String(content || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) return null;
  const list = sessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return null;
  const queue = Array.isArray(session.taskQueue) ? session.taskQueue.slice() : [];
  let nextId = Number.isInteger(session.nextTaskId) && session.nextTaskId > 0 ? session.nextTaskId : 1;
  const item = {
    id: nextId,
    content: text,
    status: 'pending',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    doneAt: null
  };
  queue.push(item);
  nextId += 1;
  session.taskQueue = queue.slice(0, 200);
  session.nextTaskId = nextId;
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return { item, queue: session.taskQueue, nextTaskId: session.nextTaskId };
}

function updateUserTask(sessionId, taskId, patch) {
  const list = sessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return null;
  const queue = Array.isArray(session.taskQueue) ? session.taskQueue.slice() : [];
  const idx = queue.findIndex((t) => String(t.id) === String(taskId));
  if (idx === -1) return null;
  const current = { ...queue[idx] };
  if (patch && typeof patch === 'object') {
    if (typeof patch.content === 'string') {
      const text = patch.content.replace(/\s+/g, ' ').trim().slice(0, 500);
      if (text) current.content = text;
    }
    if (typeof patch.status === 'string' && ['pending', 'in_progress', 'completed'].includes(patch.status)) {
      current.status = patch.status;
      current.doneAt = patch.status === 'completed' ? (current.doneAt || Date.now()) : null;
    }
  }
  current.updatedAt = Date.now();
  queue[idx] = current;
  session.taskQueue = queue;
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return { item: current, queue: session.taskQueue, nextTaskId: session.nextTaskId || 1 };
}

function removeUserTask(sessionId, taskId) {
  const list = sessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return null;
  const queue = Array.isArray(session.taskQueue) ? session.taskQueue : [];
  const nextQueue = queue.filter((t) => String(t.id) !== String(taskId));
  if (nextQueue.length === queue.length) return null;
  session.taskQueue = nextQueue;
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return { queue: session.taskQueue, nextTaskId: session.nextTaskId || 1 };
}

function clearCompletedUserTasks(sessionId) {
  const list = sessions();
  const session = list.find((s) => s.id === sessionId);
  if (!session) return null;
  const queue = Array.isArray(session.taskQueue) ? session.taskQueue : [];
  session.taskQueue = queue.filter((t) => t && t.status !== 'completed');
  session.updatedAt = Date.now();
  db.set('sessions', list);
  return { queue: session.taskQueue, nextTaskId: session.nextTaskId || 1 };
}

function workspaces() {
  return db.get('workspaces') || [];
}

function addWorkspace(dir) {
  const list = workspaces();
  if (!list.includes(dir)) {
    list.unshift(dir);
    db.set('workspaces', list.slice(0, 12));
  }
  return workspaces();
}

function removeWorkspace(dir) {
  db.set('workspaces', workspaces().filter((w) => w !== dir));
  return workspaces();
}

function sessionSummaries() {
  return sessions().map((s) => ({
    id: s.id,
    title: s.title,
    workspace: s.workspace,
    todos: (s.todos || []).length,
    messages: (s.messages || []).length,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt
  }));
}

module.exports = {
  DEFAULT_SETTINGS,
  settings,
  publicSettings,
  saveSettings,
  sessions,
  sessionSummaries,
  getSession,
  createSession,
  saveSession,
  deleteSession,
  renameSession,
  getTaskQueue,
  saveTaskQueue,
  addUserTask,
  updateUserTask,
  removeUserTask,
  clearCompletedUserTasks,
  workspaces,
  addWorkspace,
  removeWorkspace,
  extensions,
  publicExtensions,
  saveExtensions
};

