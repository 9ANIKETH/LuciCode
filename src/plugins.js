'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function homeDir() {
  try { return os.homedir(); } catch { return ''; }
}

function uniq(arr) {
  const out = [];
  const seen = new Set();
  for (const x of arr || []) {
    const k = String(x || '');
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function pluginDirs(extra = [], workspace = '') {
  const home = homeDir();
  const dirs = [];
  const push = (p) => { if (p) dirs.push(path.resolve(p)); };
  if (home) {
    push(path.join(home, '.lucidcode', 'plugins'));
    push(path.join(home, '.config', 'lucidcode', 'plugins'));
  }
  if (process.env.APPDATA) {
    push(path.join(process.env.APPDATA, 'lucidcode', 'plugins'));
  }
  if (workspace) {
    push(path.join(workspace, '.lucidcode', 'plugins'));
    push(path.join(workspace, 'plugins'));
  }
  for (const p of extra || []) push(p);
  return uniq(dirs);
}

function safeId(s) {
  return String(s || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || ('plugin_' + crypto.randomUUID().slice(0, 8));
}

async function readJson(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
}

async function discoverPlugins({ workspace = '', config = {} } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  if (cfg.enabled === false) return [];
  const extra = Array.isArray(cfg.extraPaths) ? cfg.extraPaths : [];
  const disabled = new Set((Array.isArray(cfg.disabled) ? cfg.disabled : []).map((s) => String(s)));
  const dirs = pluginDirs(extra, workspace);
  const out = [];
  const seen = new Set();

  for (const dir of dirs) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      try {
        let root = dir;
        let manifestPath = '';
        let entryFile = '';
        let idBase = ent.name;
        if (ent.isDirectory()) {
          root = path.join(dir, ent.name);
          manifestPath = path.join(root, 'plugin.json');
          entryFile = path.join(root, 'index.js');
          idBase = ent.name;
        } else if (ent.isFile() && ent.name.endsWith('.js')) {
          root = dir;
          manifestPath = '';
          entryFile = path.join(dir, ent.name);
          idBase = ent.name.replace(/\.js$/i, '');
        } else {
          continue;
        }
        let manifest = {};
        try { await fsp.access(entryFile, fs.constants.R_OK); } catch { continue; }
        if (manifestPath) {
          const mj = await readJson(manifestPath);
          if (mj && typeof mj === 'object') manifest = mj;
        }
        const id = safeId(manifest.id || idBase);
        if (seen.has(id)) continue;
        seen.add(id);
        const name = String(manifest.name || idBase || id);
        const description = String(manifest.description || 'Local plugin').slice(0, 300);
        const version = String(manifest.version || '').slice(0, 40);
        const scope = workspace && root.startsWith(path.resolve(workspace)) ? 'workspace' : 'global';
        out.push({
          id,
          name,
          description,
          version,
          path: root,
          entry: entryFile,
          manifest: manifestPath || '',
          scope,
          enabled: !disabled.has(id),
        });
      } catch { /* ignore */ }
    }
  }
  out.sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'workspace' ? -1 : 1));
  return out;
}

function loadPluginModule(plugin) {
  try {
    const resolved = require.resolve(plugin.entry);
    delete require.cache[resolved];
    // eslint-disable-next-line import/no-dynamic-require, global-require
    const mod = require(resolved);
    return mod || null;
  } catch (err) {
    return { __error: err && err.message ? err.message : 'Failed to load plugin' };
  }
}

function normalizeToolDef(plugin, t) {
  if (!t || typeof t !== 'object') return null;
  const fn = t.function || t;
  const rawName = String(fn.name || t.name || '').trim();
  if (!rawName) return null;
  const fullName = rawName.startsWith(`plugin_${plugin.id}_`) ? rawName : `plugin_${plugin.id}_${safeId(rawName)}`;
  return {
    type: 'function',
    function: {
      name: fullName,
      description: String(fn.description || t.description || `Tool from plugin ${plugin.name}`).slice(0, 1000),
      parameters: fn.parameters || t.parameters || { type: 'object', properties: {} },
    },
    _pluginId: plugin.id,
    _pluginTool: rawName,
  };
}

async function getPluginTools(plugin) {
  if (!plugin || !plugin.enabled) return [];
  const mod = loadPluginModule(plugin);
  if (!mod || mod.__error) return [];
  let defs = [];
  try {
    if (Array.isArray(mod.tools)) defs = mod.tools;
    else if (typeof mod.getTools === 'function') defs = await mod.getTools();
  } catch {
    defs = [];
  }
  return defs.map((t) => normalizeToolDef(plugin, t)).filter(Boolean);
}

async function getAllPluginTools({ workspace = '', config = {} } = {}) {
  const plugins = await discoverPlugins({ workspace, config });
  const tools = [];
  const map = new Map(); // fullName -> { plugin, localName }
  for (const p of plugins) {
    if (!p.enabled) continue;
    const defs = await getPluginTools(p);
    for (const d of defs) {
      tools.push({ type: d.type, function: d.function });
      map.set(d.function.name, { plugin: p, localName: d._pluginTool });
    }
  }
  return { tools, map, plugins };
}

async function executePluginTool(fullName, args, { workspace = '', config = {}, signal } = {}) {
  const { map } = await getAllPluginTools({ workspace, config });
  const entry = map.get(fullName);
  if (!entry) throw new Error(`Plugin tool not found: ${fullName}`);
  const mod = loadPluginModule(entry.plugin);
  if (!mod || mod.__error) throw new Error(mod && mod.__error ? mod.__error : 'Plugin failed to load');
  if (typeof mod.execute !== 'function') throw new Error(`Plugin ${entry.plugin.name} has no execute() export`);
  const ctx = { workspace, signal, pluginId: entry.plugin.id };
  const result = await mod.execute(entry.localName, args || {}, ctx);
  if (result && typeof result === 'object' && ('ok' in result || 'output' in result || 'summary' in result)) return result;
  const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  return { ok: true, summary: `Plugin ${entry.plugin.name}: ${entry.localName}`, output: String(text || '').slice(0, 60000) };
}

async function listPluginsSummary(opts = {}) {
  const plugins = await discoverPlugins(opts);
  return Promise.all(plugins.map(async (p) => {
    let toolCount = 0;
    let error = '';
    if (p.enabled) {
      const mod = loadPluginModule(p);
      if (mod && mod.__error) error = String(mod.__error).slice(0, 200);
      else {
        try { toolCount = (await getPluginTools(p)).length; } catch { toolCount = 0; }
      }
    }
    return { id: p.id, name: p.name, description: p.description, version: p.version, scope: p.scope, enabled: p.enabled, path: p.path, entry: p.entry, toolCount, error };
  }));
}

module.exports = {
  discoverPlugins,
  getAllPluginTools,
  executePluginTool,
  listPluginsSummary,
  pluginDirs,
  safeId,
};
