'use strict';

/*
 * Lucas AI preload.
 * Only this explicit, small API is exposed to the sandboxed renderer.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch {
      /* ignore renderer callback errors */
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('agent', {
  // App + settings
  getState: () => ipcRenderer.invoke('app:state'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  quit: () => ipcRenderer.invoke('app:quit'),
  openUrl: (url) => ipcRenderer.invoke('router:open-url', url),
  setTheme: (theme) => ipcRenderer.invoke('ui:set-theme', theme),

  // Service
  routerStatus: (force) => ipcRenderer.invoke('router:status', force),
  startRouter: () => ipcRenderer.invoke('router:start'),

  // Sessions
  createSession: (payload) => ipcRenderer.invoke('session:create', payload),
  getSession: (id) => ipcRenderer.invoke('session:get', id),
  deleteSession: (id) => ipcRenderer.invoke('session:delete', id),
  renameSession: (id, title) => ipcRenderer.invoke('session:rename', id, title),

  // User task queue (right panel)
  listTasks: (sessionId) => ipcRenderer.invoke('tasks:list', sessionId),
  addTask: (payload) => ipcRenderer.invoke('tasks:add', payload),
  updateTask: (payload) => ipcRenderer.invoke('tasks:update', payload),
  removeTask: (payload) => ipcRenderer.invoke('tasks:remove', payload),
  clearCompletedTasks: (sessionId) => ipcRenderer.invoke('tasks:clear-completed', sessionId),

  // Workspace
  chooseWorkspace: () => ipcRenderer.invoke('workspace:choose'),
  setWorkspace: (dir) => ipcRenderer.invoke('workspace:set', dir),
  toggleFavoriteWorkspace: (dir) => ipcRenderer.invoke('workspace:toggle-favorite', dir),
  tree: (dir) => ipcRenderer.invoke('workspace:tree', dir),
  readFile: (dir, relPath) => ipcRenderer.invoke('workspace:read-file', dir, relPath),
  revealFile: (dir, relPath) => ipcRenderer.invoke('workspace:reveal', dir, relPath),
  openFile: (dir, relPath) => ipcRenderer.invoke('workspace:open-file', dir, relPath),

  // Agent
  send: (payload) => ipcRenderer.invoke('chat:send', payload),
  stop: (sessionId) => ipcRenderer.invoke('chat:stop', sessionId),
  respondApproval: (payload) => ipcRenderer.invoke('approval:respond', payload),

  // Extensions (skills, plugins)
  getExtensions: () => ipcRenderer.invoke('extensions:get'),
  saveExtensions: (patch) => ipcRenderer.invoke('extensions:save', patch),
  listSkills: () => ipcRenderer.invoke('skills:list'),
  listPlugins: () => ipcRenderer.invoke('plugins:list'),

  // Events
  onAgentEvent: (cb) => subscribe('agent:event', cb),
  onRouterStatus: (cb) => subscribe('router:status', cb),
  onSessionsChanged: (cb) => subscribe('sessions:changed', cb),
  onWorkspacesChanged: (cb) => subscribe('workspaces:changed', cb),
  onSettingsChanged: (cb) => subscribe('settings:changed', cb),
  onExtensionsChanged: (cb) => subscribe('extensions:changed', cb),
  onTasksChanged: (cb) => subscribe('tasks:changed', cb)
});
