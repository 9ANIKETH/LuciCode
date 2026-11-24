'use strict';

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function nowId() {
  return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);
}

class McpClient {
  constructor(name, config) {
    this.name = name;
    this.config = config || {};
    this.proc = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.status = 'stopped'; // stopped | starting | running | error
    this.error = '';
    this.initialized = false;
    this.startPromise = null;
  }

  send(msg) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) throw new Error('MCP server is not running');
    const json = JSON.stringify(msg);
    // Use newline-delimited JSON (widely supported by modern MCP servers)
    this.proc.stdin.write(json + '\n');
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.send(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    try { this.send({ jsonrpc: '2.0', method, params }); } catch { /* ignore */ }
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(msg, 'id') && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = new Error((msg.error && msg.error.message) || 'MCP error');
        e.code = msg.error && msg.error.code;
        p.reject(e);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // notifications/requests from server ignored for now
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
    while (true) {
      // Try Content-Length framing
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      const headerEndN = this.buffer.indexOf('\n\n');
      let used = -1;
      let sepLen = 0;
      let idx = -1;
      if (headerEnd !== -1 && (headerEndN === -1 || headerEnd < headerEndN)) { idx = headerEnd; sepLen = 4; }
      else if (headerEndN !== -1) { idx = headerEndN; sepLen = 2; }
      if (idx !== -1) {
        const header = this.buffer.slice(0, idx).toString('utf8');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (m) {
          const len = parseInt(m[1], 10);
          const total = idx + sepLen + len;
          if (this.buffer.length < total) return;
          const body = this.buffer.slice(idx + sepLen, total).toString('utf8');
          this.buffer = this.buffer.slice(total);
          try { this.handleMessage(JSON.parse(body)); } catch { /* ignore */ }
          continue;
        }
      }
      // Try newline-delimited JSON
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) return;
      let line = this.buffer.slice(0, nl).toString('utf8').replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      line = line.trim();
      if (!line) continue;
      if (line.startsWith('{') || line.startsWith('[')) {
        try { this.handleMessage(JSON.parse(line)); } catch { /* ignore partial */ }
      }
      // else ignore non-JSON noise
    }
  }

  async start() {
    if (this.status === 'running') return this;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _start() {
    const cfg = this.config || {};
    const command = String(cfg.command || '').trim();
    if (!command) throw new Error(`MCP server "${this.name}" has no command`);
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    const envExtra = isPlainObject(cfg.env) ? cfg.env : {};
    const env = { ...process.env };
    for (const [k, v] of Object.entries(envExtra)) env[String(k)] = String(v);
    const cwd = cfg.cwd && String(cfg.cwd).trim() ? String(cfg.cwd).trim() : process.cwd();
    this.status = 'starting';
    this.error = '';
    this.tools = [];
    this.initialized = false;

    const isWin = process.platform === 'win32';
    // On Windows, spawn via cmd for better .cmd/.bat/npx resolution
    const proc = isWin
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command, ...args], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.buffer = Buffer.alloc(0);

    proc.stdout.on('data', (d) => this.feed(d));
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      // keep last bit for diagnostics
      this.error = (this.error + '\n' + s).slice(-2000).trim();
    });
    proc.on('error', (err) => {
      this.status = 'error';
      this.error = err && err.message ? err.message : 'Failed to start MCP server';
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(this.error)); }
      this.pending.clear();
    });
    proc.on('close', (code) => {
      const wasRunning = this.status === 'running' || this.status === 'starting';
      this.status = 'stopped';
      if (wasRunning && code && code !== 0 && !this.error) this.error = `Exited with code ${code}`;
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('MCP server stopped')); }
      this.pending.clear();
      this.proc = null;
      this.initialized = false;
    });

    // initialize handshake
    const init = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: 'LucidCode', version: '1.0.1' },
    }).catch((err) => { throw new Error(err.message || 'MCP initialize failed'); });
    this.serverInfo = init && init.serverInfo ? init.serverInfo : null;
    try { this.notify('notifications/initialized', {}); } catch { /* */ }
    this.initialized = true;
    this.status = 'running';
    await this.refreshTools().catch(() => { /* tools may be unavailable */ });
    return this;
  }

  async refreshTools() {
    if (this.status !== 'running') return this.tools || [];
    try {
      const res = await this.request('tools/list', {});
      const arr = res && Array.isArray(res.tools) ? res.tools : [];
      this.tools = arr.map((t) => ({
        name: String(t.name || ''),
        description: String(t.description || ''),
        inputSchema: t.inputSchema || { type: 'object', properties: {} },
      })).filter((t) => t.name);
    } catch (err) {
      // keep previous tools, record soft error
    }
    return this.tools;
  }

  async callTool(name, args) {
    if (this.status !== 'running') await this.start();
    const res = await this.request('tools/call', { name, arguments: args || {} });
    // normalize MCP tool result to text
    const content = res && Array.isArray(res.content) ? res.content : [];
    const parts = [];
    for (const c of content) {
      if (!c) continue;
      if (c.type === 'text') parts.push(String(c.text || ''));
      else if (c.type === 'resource' && c.resource) parts.push(String(c.resource.text || c.resource.uri || JSON.stringify(c.resource)));
      else parts.push(JSON.stringify(c));
    }
    const text = parts.join('\n').trim() || (res && res.structuredContent ? JSON.stringify(res.structuredContent, null, 2) : '') || '(no output)';
    const isError = Boolean(res && res.isError);
    return { ok: !isError, output: text, isError };
  }

  async stop() {
    const proc = this.proc;
    this.status = 'stopped';
    this.initialized = false;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('MCP server stopped')); }
    this.pending.clear();
    this.proc = null;
    if (proc) {
      try { proc.stdin && proc.stdin.end(); } catch { /* */ }
      try { proc.kill(); } catch { /* */ }
      setTimeout(() => {
        try { if (!proc.killed) proc.kill('SIGKILL'); } catch { /* */ }
      }, 800).unref?.();
    }
  }

  info() {
    return {
      name: this.name,
      status: this.status,
      error: this.error || '',
      toolCount: (this.tools || []).length,
      tools: (this.tools || []).map((t) => ({ name: t.name, description: t.description })),
      serverInfo: this.serverInfo || null,
      config: sanitizeConfigForUi(this.config),
    };
  }
}

function uniq(arr) {
  const out = [];
  const seen = new Set();
  for (const x of arr || []) {
    if (seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

function maskMapValues(obj) {
  const src = isPlainObject(obj) ? obj : {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const kk = String(k || '').trim();
    if (!kk) continue;
    const val = String(v == null ? '' : v);
    out[kk] = val ? '<set>' : '';
  }
  return out;
}

function sanitizeConfigForUi(cfg) {
  const c = isPlainObject(cfg) ? cfg : {};
  return {
    command: String(c.command || ''),
    args: Array.isArray(c.args) ? c.args.map((a) => String(a)) : [],
    env: maskMapValues(c.env),
    cwd: typeof c.cwd === 'string' ? c.cwd : '',
    transport: String(c.transport || 'stdio'),
    url: typeof c.url === 'string' ? c.url : '',
    headers: maskMapValues(c.headers),
    enabled: c.enabled !== false,
  };
}

class McpManager {
  constructor() {
    this.clients = new Map(); // name -> McpClient
  }

  getServersConfig(store) {
    const s = store.settings ? store.settings() : {};
    // internal settings may carry mcpServers; fall back to defaults
    const raw = store._internalSettings ? store._internalSettings() : s;
    const servers = isPlainObject(raw.mcpServers) ? raw.mcpServers : {};
    return servers;
  }

  async syncFromConfig(serversConfig, { awaitStart = false } = {}) {
    const cfg = isPlainObject(serversConfig) ? serversConfig : {};
    for (const [name, client] of Array.from(this.clients.entries())) {
      const sc = cfg[name];
      if (!sc || sc.enabled === false) {
        await client.stop().catch(() => {});
        this.clients.delete(name);
      }
    }
    const starts = [];
    for (const [name, sc] of Object.entries(cfg)) {
      if (!sc || sc.enabled === false) continue;
      if (String(sc.transport || 'stdio') !== 'stdio') continue;
      let client = this.clients.get(name);
      const conf = { command: sc.command, args: sc.args, env: sc.env, cwd: sc.cwd, transport: sc.transport || 'stdio', url: sc.url, headers: sc.headers };
      if (!client) {
        client = new McpClient(name, conf);
        this.clients.set(name, client);
      } else {
        const old = JSON.stringify(client.config || {});
        const neu = JSON.stringify(conf || {});
        if (old !== neu) {
          await client.stop().catch(() => {});
          client = new McpClient(name, conf);
          this.clients.set(name, client);
        }
      }
      if (client.status !== 'running' && client.status !== 'starting') {
        const p = client.start().catch((err) => { client.status = 'error'; client.error = err && err.message ? err.message : String(err); });
        if (awaitStart) starts.push(p);
      } else if (client.status === 'starting' && client.startPromise && awaitStart) {
        starts.push(client.startPromise.catch(() => {}));
      }
    }
    if (awaitStart && starts.length) await Promise.allSettled(starts);
  }

  async ensureStarted(name, serversConfig) {
    const cfg = isPlainObject(serversConfig) ? serversConfig[name] : null;
    if (!cfg) throw new Error(`Unknown MCP server: ${name}`);
    if (cfg.enabled === false) throw new Error(`MCP server is disabled: ${name}`);
    let client = this.clients.get(name);
    if (!client) {
      client = new McpClient(name, { command: cfg.command, args: cfg.args, env: cfg.env, cwd: cfg.cwd, transport: cfg.transport || 'stdio', url: cfg.url, headers: cfg.headers });
      this.clients.set(name, client);
    }
    if (client.status !== 'running') await client.start();
    if (!Array.isArray(client.tools) || client.tools.length === 0) await client.refreshTools().catch(() => {});
    return client;
  }

  async listStatuses(serversConfig) {
    const cfg = isPlainObject(serversConfig) ? serversConfig : {};
    const names = uniq([...Object.keys(cfg), ...this.clients.keys()]);
    const out = [];
    for (const name of names) {
      const sc = cfg[name];
      const client = this.clients.get(name);
      if (client) {
        const info = { ...client.info(), enabled: sc ? sc.enabled !== false : false, configured: Boolean(sc) };
        if (sc && String(sc.transport || 'stdio') !== 'stdio' && !info.error) {
          info.error = 'Only stdio MCP servers are currently supported.';
          if (info.status === 'stopped') info.status = 'unsupported';
        }
        out.push(info);
      } else {
        let status = 'stopped';
        let error = '';
        if (sc && String(sc.transport || 'stdio') !== 'stdio') {
          status = 'unsupported';
          error = 'Only stdio MCP servers are currently supported.';
        } else if (sc && sc.enabled === false) {
          status = 'disabled';
        }
        out.push({ name, status, error, toolCount: 0, tools: [], enabled: sc ? sc.enabled !== false : false, configured: Boolean(sc), config: sanitizeConfigForUi(sc || {}) });
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async getAllTools(serversConfig) {
    await this.syncFromConfig(serversConfig, { awaitStart: true }).catch(() => {});
    const defs = [];
    const route = new Map(); // fullName -> { server, tool }
    for (const [name, client] of this.clients) {
      if (client.status !== 'running') continue;
      if (!Array.isArray(client.tools) || client.tools.length === 0) {
        await client.refreshTools().catch(() => {});
      }
      const tools = client.tools || [];
      for (const t of tools) {
        const fullName = `mcp_${name}_${String(t.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        defs.push({
          type: 'function',
          function: {
            name: fullName,
            description: `[MCP:${name}] ${t.description || t.name}`.slice(0, 1000),
            parameters: t.inputSchema || { type: 'object', properties: {} },
          },
        });
        route.set(fullName, { server: name, tool: t.name });
      }
    }
    this._lastRoute = route;
    return { defs, route };
  }

  async call(fullName, args, serversConfig) {
    let route = this._lastRoute;
    let entry = route && route.get(fullName);
    if (!entry) {
      const res = await this.getAllTools(serversConfig);
      route = res.route;
      entry = route.get(fullName);
    }
    if (!entry) throw new Error(`MCP tool not found: ${fullName}`);
    const client = this.clients.get(entry.server);
    if (!client) throw new Error(`MCP server not connected: ${entry.server}`);
    if (client.status !== 'running') await client.start();
    const res = await client.callTool(entry.tool, args || {});
    return { ok: res.ok !== false, summary: `MCP ${entry.server}/${entry.tool}`, output: String(res.output || '') };
  }

  async stopAll() {
    for (const client of this.clients.values()) await client.stop().catch(() => {});
    this.clients.clear();
  }
}

const manager = new McpManager();

module.exports = manager;
module.exports.McpManager = McpManager;
module.exports.McpClient = McpClient;
