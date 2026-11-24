'use strict';

/* ==========================================================================
   Lucas AI renderer
   ========================================================================== */

const api = window.agent;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  settings: null,
  sessions: [],
  workspaces: [],
  router: { online: false },
  current: null,
  live: new Map(),
  running: new Set(),
  approvalQueue: [],
  approvalActive: null,
  attachments: [],
  tree: [],
  todos: [],
  taskQueue: [],
  extensions: null,
  extStatus: { skills: [], plugins: [] },
  extLoading: false,
  version: '1.0.1',
  platform: '',
  collapsed: false,
  contextOpen: true,
  contextTab: 'files',
  queueOpen: false,
  promptTaskBySession: {},
  collapsedDirs: new Set(),
  treeWorkspace: '',
  treeTimer: null,
  previewBlobUrl: null,
  previewFile: null,
  theme: 'dark',
  usage: null,
  step: 0,
  maxSteps: 0
};

let liveMdTimer = null;
let treeRequest = 0;
let treeRefreshSoonTimer = null;

function stopTreeAutoRefresh() {
  if (state.treeTimer) {
    clearInterval(state.treeTimer);
    state.treeTimer = null;
  }
}

function startTreeAutoRefresh() {
  stopTreeAutoRefresh();
  if (!state.current || !state.current.workspace) return;
  state.treeTimer = setInterval(() => {
    if (!state.current || !state.current.workspace) return;
    loadTree(state.current.workspace, { silent: true });
  }, 4000);
}

function scheduleTreeRefresh() {
  if (!state.current || !state.current.workspace) return;
  if (treeRefreshSoonTimer) clearTimeout(treeRefreshSoonTimer);
  treeRefreshSoonTimer = setTimeout(() => {
    treeRefreshSoonTimer = null;
    if (!state.current || !state.current.workspace) return;
    loadTree(state.current.workspace, { silent: true });
  }, 350);
}

/* ------------------------------------------------------------------ utils */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function icon(name, cls = 'ico') {
  return `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
}

function toast(message, kind = '') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  $('#toasts').appendChild(node);
  setTimeout(() => {
    node.style.transition = 'opacity 180ms ease, transform 180ms ease';
    node.style.opacity = '0';
    node.style.transform = 'translateY(4px)';
    setTimeout(() => node.remove(), 200);
  }, 3600);
}

function showModal(id) {
  $(`#${id}`).classList.remove('hidden');
  document.body.dataset.modal = id;
}

function clearFilePreview() {
  const pane = $('#filePreviewPane');
  const wrap = $('#fileCodeWrap');
  if (state.previewBlobUrl) {
    try { URL.revokeObjectURL(state.previewBlobUrl); } catch { /* ignore */ }
    state.previewBlobUrl = null;
  }
  state.previewFile = null;
  if (pane) { pane.innerHTML = ''; pane.classList.add('hidden'); }
  if (wrap) wrap.classList.remove('hidden');
  const toggle = $('#filePreviewToggle');
  if (toggle) toggle.classList.add('hidden');
  $$('.ptab', toggle || document).forEach((b) => b.classList.toggle('active', b.dataset.mode === 'code'));
}

function hideModal(id) {
  if (id === 'fileModal') clearFilePreview();
  $(`#${id}`).classList.add('hidden');
  delete document.body.dataset.modal;
}

function closeTopModal() {
  const open = $$('.modal:not(.hidden)');
  if (!open.length) return false;
  const id = open[open.length - 1].id;
  if (id === 'approvalModal') return false;
  hideModal(id);
  return true;
}

function basename(dir) {
  if (!dir) return '';
  return String(dir).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
}

function timeAgo(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dayGroup(ts) {
  const d = new Date(ts);
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= start) return 'Today';
  if (ts >= start - 86_400_000) return 'Yesterday';
  if (ts >= start - 7 * 86_400_000) return 'This week';
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function fmtNumber(n) {
  return Number(n || 0).toLocaleString();
}

/* ------------------------------------------------------------------ markdown */

marked.setOptions({ gfm: true, breaks: true, headerIds: false, mangle: false });

const mdRenderer = new marked.Renderer();

mdRenderer.code = ({ text = '', lang = '' }) => {
  const language = String(lang || '').split(/\s+/)[0].trim().toLowerCase();
  let body;
  try {
    if (language && hljs.getLanguage(language)) {
      body = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    } else {
      body = hljs.highlightAuto(text).value;
    }
  } catch {
    body = esc(text);
  }
  return `<div class="code-block"><div class="code-head"><span>${esc(language || 'text')}</span><button class="code-copy" type="button">${icon('copy')} Copy</button></div><pre><code class="hljs">${body}</code></pre></div>`;
};

function md(text) {
  if (!text) return '';
  try {
    const html = marked.parse(String(text), { renderer: mdRenderer });
    return DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel'] });
  } catch {
    return `<p>${esc(text)}</p>`;
  }
}

/* ------------------------------------------------------------------ sessions */

async function init() {
  bindStaticEvents();
  const initial = await api.getState();
  state.settings = initial.settings;
  state.sessions = initial.sessions;
  state.workspaces = initial.workspaces;
  state.router = initial.router || { online: false };
  state.extensions = initial.extensions || null;
  state.version = initial.version || '1.0.0';
  state.platform = initial.platform || '';

  applyTheme(state.settings.theme || 'dark');
  applySettingsToUI();
  renderSidebar();
  renderHeader();
  updateWelcomeState();
  updateRouterUI();

  api.onAgentEvent(handleAgentEvent);
  api.onSessionsChanged((list) => {
    state.sessions = list;
    renderSidebar();
  });
  api.onWorkspacesChanged((list) => {
    state.workspaces = list;
    renderWorkspaceMenu();
  });
  api.onSettingsChanged((next) => {
    state.settings = next;
    applyTheme(next.theme || state.theme);
    applySettingsToUI();
    renderHeader();
    updateWelcomeState();
  });
  const syncNetworkStatus = async (force = false) => {
    try {
      const status = await api.routerStatus(force);
      if (status) state.router = status;
    } catch {
      state.router = state.router || { online: false };
    }
    updateRouterUI();
    updateWelcomeState();
  };

  api.onRouterStatus((status) => {
    state.router = status || { online: false };
    updateRouterUI();
    updateWelcomeState();
  });

  if (typeof api.onExtensionsChanged === 'function') {
    api.onExtensionsChanged((pub) => {
      state.extensions = pub || state.extensions;
      refreshExtensionsStatus({ silent: true });
    });
  }

  if (typeof api.onTasksChanged === 'function') {
    api.onTasksChanged((payload) => {
      if (!payload) return;
      const sid = payload.sessionId;
      if (state.current && sid === state.current.id && Array.isArray(payload.queue)) {
        state.taskQueue = payload.queue;
        renderTasks();
        renderChatQueue();
      }
      if (state.current && sid === state.current.id) {
        state.current.taskQueue = Array.isArray(payload.queue) ? payload.queue : state.current.taskQueue;
        if (Number.isInteger(payload.nextTaskId)) state.current.nextTaskId = payload.nextTaskId;
      }
    });
  }

  // Automatic network analysis/status updates
  syncNetworkStatus(true);
  setInterval(() => syncNetworkStatus(false), 10000);

  if (state.sessions.length) {
    await openSession(state.sessions[0].id);
  } else {
    renderMessages();
    renderChatQueue();
    updateComposerState();
  }

  refreshExtensionsStatus({ silent: true });
}

function renderChatQueue() {
  const box = $('#chatQueue');
  if (!box) return;
  const queue = Array.isArray(state.taskQueue) ? state.taskQueue : [];
  const doneCount = queue.filter((t) => t && t.status === 'completed').length;
  const openCount = queue.length - doneCount;
  const countEl = $('#queueCount');
  if (countEl) {
    countEl.textContent = String(openCount || queue.length || 0);
    countEl.classList.toggle('hidden', queue.length === 0);
  }
  const qbtn = $('#queueBtn');
  if (qbtn) qbtn.classList.toggle('has-open', openCount > 0);

  box.classList.toggle('hidden', !state.queueOpen);
  if (!state.queueOpen) return;

  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'chat-queue-head';
  const title = document.createElement('div');
  title.className = 'chat-queue-title';
  if (!state.current) {
    title.textContent = 'Tasks';
    head.appendChild(title);
    box.appendChild(head);
    const empty = document.createElement('div');
    empty.className = 'chat-queue-empty';
    empty.textContent = 'Open a session to see task records.';
    box.appendChild(empty);
    return;
  }
  title.textContent = queue.length ? `Tasks  ${doneCount}/${queue.length}` : 'Tasks';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-btn tiny';
  close.setAttribute('data-cqact', 'close');
  close.title = 'Close';
  close.innerHTML = icon('x');
  head.appendChild(title);
  head.appendChild(close);
  box.appendChild(head);

  if (!queue.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-queue-empty';
    empty.textContent = 'No tasks yet. Prompts you send and tasks you add are listed here with status.';
    box.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'chat-queue-list task-list';
  for (let i = 0; i < queue.length; i++) {
    const t = queue[i] || {};
    const status = t.status === 'completed' ? 'completed' : (t.status === 'in_progress' ? 'in_progress' : 'pending');
    const idNum = t.id != null ? t.id : (i + 1);
    const item = document.createElement('div');
    item.className = `task-row cq-item ${status}`;
    item.dataset.taskId = String(idNum);
    item.innerHTML = `
      <button type="button" class="task-mark" data-cqact="toggle" title="${status === 'completed' ? 'Mark pending' : 'Mark completed'}" aria-label="Toggle task">${status === 'completed' ? icon('check') : ''}</button>
      <span class="task-text"></span>
      <span class="task-meta-id">#${esc(String(idNum))}</span>
      <button type="button" class="icon-btn tiny danger task-row-del" data-cqact="remove" title="Remove">${icon('x')}</button>`;
    const textEl = item.querySelector('.task-text');
    if (textEl) textEl.textContent = String(t.content || '');
    list.appendChild(item);
  }
  box.appendChild(list);
}

function renderSidebar() {
  const list = $('#sessionList');
  if (!list) return;
  list.innerHTML = '';
  if (!state.sessions.length) {
    list.innerHTML = '<div class="session-empty">No sessions yet. Open a folder and start your first task.</div>';
    return;
  }
  const groups = new Map();
  for (const session of state.sessions) {
    const key = dayGroup(session.updatedAt || session.createdAt || Date.now());
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(session);
  }
  for (const [label, sessions] of groups) {
    const wrap = document.createElement('div');
    wrap.className = 'session-group';
    wrap.innerHTML = `<div class="session-group-label">${esc(label)}</div>`;
    for (const session of sessions) {
      const btn = document.createElement('button');
      btn.className = `session-item${state.current && state.current.id === session.id ? ' active' : ''}`;
      btn.dataset.id = session.id;
      btn.title = session.workspace || '';
      btn.innerHTML = `
        ${icon('list', 'ico s-ico')}
        <span class="s-title">${esc(session.title || 'Untitled')}</span>
        <span class="s-time">${timeAgo(session.updatedAt || session.createdAt)}</span>
        <span class="s-del" title="Delete session">${icon('trash')}</span>`;
      btn.addEventListener('click', async (event) => {
        if (event.target.closest('.s-del')) {
          event.stopPropagation();
          if (confirm(`Delete "${session.title || 'this session'}"?`)) {
            await api.deleteSession(session.id);
            if (state.current && state.current.id === session.id) {
              state.current = null;
              state.sessions = state.sessions.filter((s) => s.id !== session.id);
              renderSidebar();
              if (state.sessions.length) await openSession(state.sessions[0].id);
              else {
                state.taskQueue = [];
                renderChatQueue();
                renderMessages();
                renderHeader();
                updateComposerState();
              }
            } else {
              state.sessions = state.sessions.filter((s) => s.id !== session.id);
              renderSidebar();
            }
          }
          return;
        }
        await openSession(session.id);
      });
      btn.addEventListener('dblclick', async (event) => {
        if (event.target.closest('.s-del')) return;
        const name = prompt('Rename session', session.title || 'Untitled');
        if (name && name.trim()) {
          await api.renameSession(session.id, name.trim());
          state.sessions = state.sessions.map((s) => (s.id === session.id ? { ...s, title: name.trim() } : s));
          if (state.current && state.current.id === session.id) state.current.title = name.trim();
          renderSidebar();
          renderHeader();
        }
      });
      wrap.appendChild(btn);
    }
    list.appendChild(wrap);
  }
}

async function openSession(id) {
  const session = await api.getSession(id);
  if (!session) return;
  const prevWorkspace = state.treeWorkspace || (state.current && state.current.workspace) || '';
  state.current = session;
  state.todos = Array.isArray(session.todos) ? session.todos : [];
  state.taskQueue = Array.isArray(session.taskQueue) ? session.taskQueue : [];
  state.usage = null;
  if ((session.workspace || '') !== prevWorkspace) {
    state.collapsedDirs = new Set();
  }
  state.treeWorkspace = session.workspace || '';
  renderSidebar();
  renderChatQueue();
  renderHeader();
  renderMessages();
  renderTasks();
  updateComposerState();
  if (session.workspace) {
    loadTree(session.workspace);
    startTreeAutoRefresh();
  } else {
    state.tree = [];
    renderTree();
    stopTreeAutoRefresh();
  }
  scrollBottom(true);
}

async function newSession(workspace, { silent = false } = {}) {
  let dir = workspace || (state.current && state.current.workspace) || state.settings.lastWorkspace;
  if (!dir) {
    dir = await api.chooseWorkspace();
    if (!dir) return null;
    state.settings.lastWorkspace = dir;
  }
  const session = await api.createSession({ workspace: dir });
  const snapshot = await api.getState();
  state.sessions = snapshot.sessions;
  renderSidebar();
  await openSession(session.id);
  if (!silent) $('#input').focus();
  return session;
}

async function openWorkspacePicker() {
  const dir = await api.chooseWorkspace();
  if (!dir) return;
  state.settings.lastWorkspace = dir;
  await newSession(dir);
  toast(`Opened ${basename(dir)}`, 'ok');
}

/* ------------------------------------------------------------------ header / status */

function renderHeader() {
  const session = state.current;
  $('#crumbWs').textContent = session && session.workspace ? basename(session.workspace) : 'Lucas AI';
  $('#crumbSession').textContent = session ? session.title || 'New session' : 'New session';
  $('#composerFolderName').textContent = session && session.workspace ? basename(session.workspace) : 'No folder';
  updateWelcomeState();
}

function updateComposerState() {
  const running = state.current && state.running.has(state.current.id);
  $('#stopBtn').classList.toggle('hidden', !running);
  $('#sendBtn').classList.toggle('hidden', Boolean(running));
  $('#sendBtn').disabled = false;
  if (state.usage) {
    $('#tokenInfo').textContent = `${fmtNumber(state.usage.total_tokens)} tokens · ${state.step || 1} step${(state.step || 1) === 1 ? '' : 's'}`;
  } else if (running) {
    $('#tokenInfo').textContent = 'Lucas AI is working...';
  } else {
    $('#tokenInfo').textContent = '';
  }
}

function autoGrow() {
  const el = $('#input');
  if (!el) return;
  el.style.height = 'auto';
  const next = Math.min(el.scrollHeight, 180);
  el.style.height = next + 'px';
  el.style.overflowY = el.scrollHeight > 180 ? 'auto' : 'hidden';
}

function updateRouterUI() {
  const online = Boolean(state.router && state.router.online);
  const net = $('#routerNet');
  if (net) {
    net.classList.remove('good', 'fair', 'poor', 'off');
    net.classList.add(online ? 'good' : 'poor');
    const use = net.querySelector('use');
    if (use) use.setAttribute('href', online ? '#i-wifi' : '#i-wifi-off');
  }
  const label = $('#routerLabel');
  if (label) label.textContent = '';
  const row = $('#routerStatusRow');
  if (row) {
    const tip = online ? 'Connected network' : 'Disconnected network';
    row.title = tip;
    row.setAttribute('aria-label', tip);
  }
}

function applySettingsToUI() {
  renderHeader();
  updateWelcomeState();
  updateComposerState();
}

/* ------------------------------------------------------------------ welcome */

function updateWelcomeState() {
  const folder = (state.current && state.current.workspace) || (state.settings && state.settings.lastWorkspace) || '';
  const text = $('#welcomeFolderText');
  if (text) text.textContent = folder || 'Lucas AI works inside the folder you choose.';
  const action = $('#welcomeOpenFolder .start-action');
  if (action) action.textContent = folder ? 'Change folder' : 'Open folder';
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  state.theme = next;
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('lucidcode.theme', next);
  } catch {
    /* ignore */
  }
  const btn = $('#themeBtn');
  if (btn) {
    btn.innerHTML = `<svg class="ico"><use href="#i-${next === 'light' ? 'moon' : 'sun'}"/></svg>`;
    btn.title = next === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
  }
  if (api.setTheme) api.setTheme(next).catch(() => {});
}

function toggleTheme() {
  const next = state.theme === 'light' ? 'dark' : 'light';
  applyTheme(next);
  api.saveSettings({ theme: next }).then((settings) => {
    state.settings = settings;
  }).catch(() => {});
}

/* ------------------------------------------------------------------ messages */

function liveFor(sessionId) {
  if (!state.live.has(sessionId)) {
    state.live.set(sessionId, {
      text: '',
      reasoning: '',
      tools: [],
      status: 'Thinking',
      step: 0,
      maxSteps: 0,
      usage: null
    });
  }
  return state.live.get(sessionId);
}

function renderMessages() {
  const container = $('#messages');
  const wrap = $('#chatWrap');
  const keepBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 180;
  container.innerHTML = '';

  const session = state.current;
  const messages = session ? session.messages || [] : [];
  const toolResults = new Map();
  for (const m of messages) {
    if (m.role === 'tool' && m.tool_call_id) {
      let parsed = null;
      try {
        parsed = JSON.parse(m.content || '{}');
      } catch {
        parsed = { ok: false, summary: 'Tool result', output: String(m.content || '') };
      }
      toolResults.set(m.tool_call_id, parsed);
    }
  }

  let rendered = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      const row = document.createElement('div');
      row.className = 'msg-user';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      if (Array.isArray(msg.attachments) && msg.attachments.length) {
        const list = document.createElement('div');
        list.className = 'msg-attachments';
        for (const a of msg.attachments) {
          const chip = document.createElement('span');
          chip.className = 'msg-attach';
          chip.innerHTML = `${icon('attach')}<span></span>`;
          chip.querySelector('span').textContent = a && a.name ? a.name : 'file';
          chip.title = a && a.name ? a.name : 'file';
          list.appendChild(chip);
        }
        bubble.appendChild(list);
      }
      const text = document.createElement('div');
      text.textContent = msg.display || msg.content || '';
      bubble.appendChild(text);
      row.appendChild(bubble);
      container.appendChild(row);
      rendered += 1;
    } else if (msg.role === 'assistant') {
      const text = String(msg.content || '').trim();
      const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      // Show only the final assistant reply to avoid repeated "Lucas AI" blocks during/after tool steps
      if (!text || hasTools) continue;
      container.appendChild(assistantBlock(msg, toolResults));
      rendered += 1;
    } else if (msg.role === 'error') {
      container.appendChild(errorBlock(msg.content || 'Something went wrong.'));
      rendered += 1;
    }
  }

  const live = session ? state.live.get(session.id) : null;
  if (live && (state.running.has(session.id) || live.text || live.tools.length)) {
    container.appendChild(liveBlock(live));
    rendered += 1;
  }

  $('#welcome').classList.toggle('hidden', rendered > 0);
  updateComposerState();
  if (keepBottom) scrollBottom(true);
}

function assistantBlock(msg, toolResults) {
  const row = document.createElement('div');
  row.className = 'msg-assistant';

  const avatar = document.createElement('div');
  avatar.className = 'assistant-avatar';
  avatar.textContent = 'L';

  const main = document.createElement('div');
  main.className = 'assistant-main';

  const name = document.createElement('div');
  name.className = 'assistant-name';
  name.innerHTML = '<span>Lucas AI</span>';
  main.appendChild(name);

  if (msg.content) {
    const text = document.createElement('div');
    text.className = 'md';
    text.innerHTML = md(msg.content);
    main.appendChild(text);

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    actions.innerHTML = `<button type="button" class="msg-action" data-copy-msg="1">${icon('copy')} Copy</button>`;
    main.appendChild(actions);
  }

  row.appendChild(avatar);
  row.appendChild(main);
  return row;
}

function errorBlock(message) {
  const row = document.createElement('div');
  row.className = 'msg-error';
  row.innerHTML = `<span class="err-ico">${icon('x')}</span><div class="err-body"><strong>Agent stopped</strong><p></p></div>`;
  row.querySelector('p').textContent = message;
  return row;
}

function toolMeta(name) {
  switch (name) {
    case 'read_file': return { label: 'Read', icon: 'read', tone: '' };
    case 'write_file': return { label: 'Write', icon: 'edit', tone: 'green' };
    case 'edit_file': return { label: 'Edit', icon: 'edit', tone: 'green' };
    case 'list_files': return { label: 'List', icon: 'files', tone: '' };
    case 'glob_files': return { label: 'Glob', icon: 'search', tone: '' };
    case 'grep_files': return { label: 'Grep', icon: 'search', tone: '' };
    case 'run_command': return { label: 'Shell', icon: 'terminal', tone: 'amber' };
    case 'web_fetch': return { label: 'Fetch', icon: 'globe', tone: 'cyan' };
    case 'update_todos': return { label: 'Tasks', icon: 'list', tone: '' };
    case 'consult_specialist': return { label: 'Specialist', icon: 'spark', tone: 'cyan' };
    default: return { label: name || 'Tool', icon: 'spark', tone: '' };
  }
}

function toolTarget(name, args) {
  if (!args) return '';
  if (name === 'run_command') return String(args.command || '').split('\n')[0].slice(0, 120);
  if (name === 'web_fetch') return args.url || '';
  if (name === 'grep_files') return `${args.pattern || ''}${args.include ? `  in ${args.include}` : ''}`;
  if (name === 'glob_files') return args.pattern || '';
  if (name === 'update_todos') return `${(args.todos || []).length} items`;
  if (name === 'consult_specialist') {
    const role = String(args.role || 'specialist').replace(/_/g, ' ');
    const task = String(args.task || '').replace(/\s+/g, ' ').trim();
    return `${role}${task ? ': ' + task.slice(0, 90) : ''}`;
  }
  return args.path || args.pattern || '';
}

function toolCard(call, result, mode = 'done') {
  const name = call.function ? call.function.name : call.name;
  let args = call.function ? call.function.arguments : call.args;
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}'); } catch { args = {}; }
  }
  const meta = toolMeta(name);
  const ok = !result || result.ok !== false;
  const pending = mode === 'running' || !result;
  const card = document.createElement('div');
  card.className = 'tool-card';
  if (!pending) card.classList.add(ok ? 'ok' : 'err');
  if (result && (result.diff || result.ok === false)) card.classList.add('open');

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'tool-head';

  const status = pending
    ? '<span class="spin"></span>'
    : `${icon(ok ? 'check' : 'x')} ${ok ? '' : 'failed'}`.trim();

  head.innerHTML = `
    <span class="tool-ico ${meta.tone}">${icon(meta.icon)}</span>
    <span class="tool-name">${esc(meta.label)}</span>
    <span class="tool-target">${esc(toolTarget(name, args))}</span>
    <span class="tool-status ${pending ? '' : ok ? 'ok' : 'err'}">${status}</span>
    ${icon('chevron', 'ico tool-chev')}`;

  const body = document.createElement('div');
  body.className = 'tool-body';

  if (result) {
    body.innerHTML = `<div class="tool-summary">${esc(result.summary || '')}</div>`;
    if (result.diff && result.diff.length) {
      body.appendChild(diffView(result.diff));
    } else if (result.output) {
      const pre = document.createElement('pre');
      pre.textContent = result.output;
      body.appendChild(pre);
    }
  } else {
    body.innerHTML = '<div class="tool-summary">Running...</div>';
  }

  card.appendChild(head);
  card.appendChild(body);
  head.addEventListener('click', () => card.classList.toggle('open'));
  return card;
}

function diffView(rows) {
  const diff = document.createElement('div');
  diff.className = 'diff';
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = `diff-line ${row.type}`;
    const ln = row.type === 'add' ? row.newLine : row.oldLine;
    line.innerHTML = `<span class="ln">${ln || ''}</span><span class="txt"></span>`;
    line.querySelector('.txt').textContent = row.text ?? '';
    diff.appendChild(line);
  }
  return diff;
}

function liveBlock(live) {
  const row = document.createElement('div');
  row.className = 'msg-assistant';
  row.id = 'liveMessage';

  const avatar = document.createElement('div');
  avatar.className = 'assistant-avatar';
  avatar.textContent = 'L';

  const main = document.createElement('div');
  main.className = 'assistant-main';
  main.innerHTML = `
    <div class="assistant-name"><span>Lucas AI</span><span class="step-tag" id="liveStep">${live.step ? `step ${live.step}${live.maxSteps ? `/${live.maxSteps}` : ''}` : 'starting'}</span></div>
    <div class="live-status"><span class="pulse"></span><span id="liveStatusText">${esc(live.status || 'Thinking')}</span></div>`;

  row.appendChild(avatar);
  row.appendChild(main);
  return row;
}

function renderLiveTools(root, live) {
  // intentionally hidden to keep chat UI/context lightweight
}

function scheduleLiveText() {
  // streaming text/reasoning hidden to keep UI lightweight and save context
}

function updateLiveUI() {
  if (!state.current) return;
  const live = state.live.get(state.current.id);
  if (!live) return;
  const step = $('#liveStep');
  if (step) step.textContent = live.step ? `step ${live.step}${live.maxSteps ? `/${live.maxSteps}` : ''}` : 'starting';
  const status = $('#liveStatusText');
  if (status) status.textContent = live.status || 'Working';
}

function scrollBottom(force = false) {
  const wrap = $('#chatWrap');
  if (!wrap) return;
  if (force) wrap.scrollTop = wrap.scrollHeight;
}

/* ------------------------------------------------------------------ agent events */

function handleAgentEvent(event) {
  const { sessionId, type } = event;
  if (!sessionId) return;

  if (type === 'run-start') {
    state.running.add(sessionId);
    state.live.set(sessionId, { text: '', reasoning: '', tools: [], status: 'Thinking', step: 0, maxSteps: 0, usage: null });
    state.usage = null;
    state.step = 0;
    if (state.current && state.current.id === sessionId) {
      renderMessages();
      scrollBottom(true);
      updateComposerState();
    }
    return;
  }

  const live = liveFor(sessionId);

  switch (type) {
    case 'approval-request':
      enqueueApproval(sessionId, event.approval || {});
      break;
    case 'step':
      live.step = event.step;
      live.maxSteps = event.maxSteps;
      live.status = `Step ${event.step} of ${event.maxSteps}`;
      state.step = event.step;
      if (state.current && state.current.id === sessionId) updateLiveUI();
      break;
    case 'text':
      live.text += event.text || '';
      live.status = 'Writing';
      if (state.current && state.current.id === sessionId) updateLiveUI();
      break;
    case 'reasoning':
      live.reasoning += event.text || '';
      live.status = 'Thinking';
      if (state.current && state.current.id === sessionId) updateLiveUI();
      break;
    case 'assistant':
      live.text = event.content || live.text;
      if (event.reasoning) live.reasoning = event.reasoning;
      if (state.current && state.current.id === sessionId) {
        const el = $('#liveText');
        if (el) el.innerHTML = md(live.text);
      }
      break;
    case 'tool-start': {
      live.tools.push({ id: event.id, name: event.name, args: event.args, status: 'running', result: null });
      live.status = `Running ${toolMeta(event.name).label}`;
      if (state.current && state.current.id === sessionId) updateLiveUI();
      break;
    }
    case 'tool-running': {
      const tool = live.tools.find((t) => t.id === event.id);
      if (tool) tool.status = 'running';
      if (state.current && state.current.id === sessionId) updateLiveUI();
      break;
    }
    case 'tool-result': {
      const tool = live.tools.find((t) => t.id === event.id);
      if (tool) {
        tool.status = 'done';
        tool.result = {
          ok: event.ok,
          summary: event.summary,
          output: event.output,
          diff: event.diff
        };
      }
      live.status = 'Thinking';
      if (state.current && state.current.id === sessionId) {
        updateLiveUI();
        if (['write_file', 'edit_file', 'run_command', 'run_terminal_command'].includes(event.name)) {
          scheduleTreeRefresh();
        }
      }
      break;
    }
    case 'todos':
      state.todos = event.todos || [];
      if (state.current && state.current.id === sessionId) {
        renderTasks();
        if (state.todos.length && state.contextOpen && state.contextTab !== 'tasks') {
          // keep user tab, but badge/progress always updated; optional: auto-switch when many tasks start
        }
      }
      break;
    case 'usage':
      live.usage = event.usage;
      state.usage = event.usage;
      if (state.current && state.current.id === sessionId) updateComposerState();
      break;
    case 'done':
      if (event.usage) {
        state.usage = event.usage;
        updateComposerState();
      }
      break;
    case 'run-end':
      state.running.delete(sessionId);
      state.live.delete(sessionId);
      if (state.current && state.current.id === sessionId) {
        if (!event.ok && event.error && !event.aborted) toast(event.error, 'err');
        refreshCurrent().then(() => {
          renderMessages();
          updateComposerState();
          renderTasks();
          renderChatQueue();
          if (state.current && state.current.workspace) loadTree(state.current.workspace, { silent: true });
          scrollBottom(true);
        });
      } else if (state.current && state.current.workspace) {
        loadTree(state.current.workspace, { silent: true });
      }
      api.getState().then((snapshot) => {
        state.sessions = snapshot.sessions;
        renderSidebar();
      }).catch(() => {});
      break;
    default:
      break;
  }
}

async function refreshCurrent() {
  if (!state.current) return;
  const session = await api.getSession(state.current.id);
  if (session) {
    state.current = session;
    state.todos = Array.isArray(session.todos) ? session.todos : [];
    state.taskQueue = Array.isArray(session.taskQueue) ? session.taskQueue : [];
    renderHeader();
  }
}

/* ------------------------------------------------------------------ tree */

async function loadTree(workspace, opts = {}) {
  if (!workspace) {
    state.tree = [];
    state.treeWorkspace = '';
    renderTree();
    return;
  }
  const token = ++treeRequest;
  try {
    const tree = await api.tree(workspace);
    if (token !== treeRequest) return;
    if (state.current && state.current.workspace && workspace !== state.current.workspace) return;
    state.treeWorkspace = workspace;
    state.tree = tree || [];
    renderTree();
  } catch {
    if (token !== treeRequest) return;
    if (!opts.silent) {
      state.tree = [];
      renderTree();
    }
  }
}

function renderTree() {
  const box = $('#cpFiles');
  box.innerHTML = '';
  if (!state.current || !state.current.workspace) {
    box.innerHTML = '<div class="cp-empty">No folder open.<br>Use the folder button in the composer to open a project.</div>';
    return;
  }
  if (!state.tree.length) {
    box.innerHTML = '<div class="cp-empty">This folder is empty or cannot be read.</div>';
    return;
  }
  const root = document.createElement('div');
  root.className = 'tree-node';
  for (const node of state.tree) root.appendChild(treeNode(node));
  box.appendChild(root);
}

function treeNode(node) {
  const wrap = document.createElement('div');
  wrap.className = 'tree-node';
  const row = document.createElement('button');
  row.type = 'button';
  row.className = `tree-row ${node.type === 'dir' ? 'dir' : 'file'}`;
  row.title = node.path;
  if (node.type === 'dir') {
    const isClosed = state.collapsedDirs && state.collapsedDirs.has(node.path);
    if (isClosed) wrap.classList.add('closed');
    row.innerHTML = `${icon('chevron', 'tree-caret')}${icon('folder')}<span class="tname">${esc(node.name)}</span>`;
    const children = document.createElement('div');
    children.className = 'tree-children';
    for (const child of (node.children || [])) children.appendChild(treeNode(child));
    row.addEventListener('click', () => {
      const closed = wrap.classList.toggle('closed');
      if (!state.collapsedDirs) state.collapsedDirs = new Set();
      if (closed) state.collapsedDirs.add(node.path);
      else state.collapsedDirs.delete(node.path);
    });
    wrap.appendChild(row);
    wrap.appendChild(children);
  } else {
    row.innerHTML = `<span class="tree-caret" style="visibility:hidden"></span>${icon('files')}<span class="tname">${esc(node.name)}</span>`;
    row.addEventListener('click', () => previewFile(node.path));
    wrap.appendChild(row);
  }
  return wrap;
}

function isPreviewableFile(relPath) {
  const ext = String(relPath || '').split('.').pop().toLowerCase();
  return ['html', 'htm', 'md', 'markdown', 'svg'].includes(ext);
}

function buildLivePreviewHtml(relPath, content) {
  const ext = String(relPath || '').split('.').pop().toLowerCase();
  const text = String(content || '');
  if (ext === 'svg') {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;display:grid;place-items:center;background:#0b0d12}svg,img{max-width:100%;max-height:100vh}</style></head><body>${text}</body></html>`;
  }
  if (ext === 'md' || ext === 'markdown') {
    let body = esc(text).replace(/\n/g, '<br>');
    try {
      body = DOMPurify.sanitize(marked.parse(text, { renderer: mdRenderer }));
    } catch { /* fallback */ }
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:dark light}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:20px;line-height:1.6;background:#0f141d;color:#e8edf5}a{color:#2dd4bf}pre{background:#0b0f16;padding:12px;border-radius:8px;overflow:auto;border:1px solid #1f2736}code{font-family:ui-monospace,Consolas,monospace}img{max-width:100%}h1,h2,h3{line-height:1.25}blockquote{margin:0;padding-left:12px;border-left:3px solid #2dd4bf;color:#aab4c5}</style></head><body>${body}</body></html>`;
  }
  // html/htm
  if (/<html[\s>]/i.test(text) || /<!doctype\s+html/i.test(text)) return text;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base href="about:blank"></head><body>${text}</body></html>`;
}

function renderFilePreview(relPath, content) {
  const pane = $('#filePreviewPane');
  const wrap = $('#fileCodeWrap');
  const toggle = $('#filePreviewToggle');
  if (!pane) return;
  if (state.previewBlobUrl) {
    try { URL.revokeObjectURL(state.previewBlobUrl); } catch { /* ignore */ }
    state.previewBlobUrl = null;
  }
  const html = buildLivePreviewHtml(relPath, content);
  const blob = new Blob([html], { type: 'text/html' });
  state.previewBlobUrl = URL.createObjectURL(blob);
  const iframe = document.createElement('iframe');
  iframe.className = 'preview-frame';
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.src = state.previewBlobUrl;
  pane.innerHTML = '';
  pane.appendChild(iframe);
  if (wrap) wrap.classList.add('hidden');
  pane.classList.remove('hidden');
  if (toggle) {
    toggle.classList.remove('hidden');
    $$('.ptab', toggle).forEach((b) => b.classList.toggle('active', b.dataset.mode === 'preview'));
  }
}

function showFileCodeView() {
  const pane = $('#filePreviewPane');
  const wrap = $('#fileCodeWrap');
  const toggle = $('#filePreviewToggle');
  if (pane) pane.classList.add('hidden');
  if (wrap) wrap.classList.remove('hidden');
  if (toggle) $$('.ptab', toggle).forEach((b) => b.classList.toggle('active', b.dataset.mode === 'code'));
}

async function previewFile(relPath) {
  if (!state.current || !state.current.workspace) return;
  const result = await api.readFile(state.current.workspace, relPath);
  if (!result.ok) {
    toast(result.error || 'Cannot read file', 'err');
    return;
  }
  clearFilePreview();
  $('#fileTitle').textContent = basename(relPath);
  $('#filePath').textContent = relPath;
  const code = $('#fileCode');
  const language = String(relPath).split('.').pop().toLowerCase();
  try {
    code.innerHTML = hljs.getLanguage(language)
      ? hljs.highlight(result.content, { language, ignoreIllegals: true }).value
      : hljs.highlightAuto(result.content).value;
  } catch {
    code.textContent = result.content;
  }
  state.previewFile = isPreviewableFile(relPath) ? { path: relPath, content: result.content } : null;
  const toggle = $('#filePreviewToggle');
  if (state.previewFile) {
    if (toggle) {
      toggle.classList.remove('hidden');
      $$('.ptab', toggle).forEach((b) => b.classList.toggle('active', b.dataset.mode === 'code'));
    }
  } else {
    if (toggle) toggle.classList.add('hidden');
  }
  showModal('fileModal');
}

function applyContextTab() {
  const tab = state.contextTab === 'tasks' ? 'tasks' : 'files';
  state.contextTab = tab;
  $$('.cp-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  const tasks = tab === 'tasks';
  const filesEl = $('#cpFiles');
  const tasksEl = $('#cpTasks');
  if (filesEl) filesEl.classList.toggle('hidden', tasks);
  if (tasksEl) tasksEl.classList.toggle('hidden', !tasks);
}

async function addQueuedTask() {
  if (!state.current) { toast('Open a session first', 'err'); return; }
  const input = $('#taskInput');
  const text = String((input && input.value) || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  try {
    const res = await api.addTask({ sessionId: state.current.id, content: text });
    if (res && Array.isArray(res.queue)) {
      state.taskQueue = res.queue;
      if (input) { input.value = ''; input.focus(); }
      renderTasks();
    } else {
      toast('Could not add task', 'err');
    }
  } catch (err) {
    toast((err && err.message) || 'Could not add task', 'err');
  }
}

async function updateQueuedTask(taskId, patch) {
  if (!state.current || taskId == null) return;
  try {
    const res = await api.updateTask({ sessionId: state.current.id, taskId, patch: patch || {} });
    if (res && Array.isArray(res.queue)) {
      state.taskQueue = res.queue;
      renderTasks();
    }
  } catch (err) {
    toast((err && err.message) || 'Could not update task', 'err');
  }
}

async function removeQueuedTask(taskId) {
  if (!state.current || taskId == null) return;
  try {
    const res = await api.removeTask({ sessionId: state.current.id, taskId });
    if (res && Array.isArray(res.queue)) {
      state.taskQueue = res.queue;
      renderTasks();
    }
  } catch (err) {
    toast((err && err.message) || 'Could not remove task', 'err');
  }
}

async function clearDoneQueuedTasks() {
  if (!state.current) return;
  try {
    const res = await api.clearCompletedTasks(state.current.id);
    if (res && Array.isArray(res.queue)) {
      state.taskQueue = res.queue;
      renderTasks();
    }
  } catch (err) {
    toast((err && err.message) || 'Could not clear tasks', 'err');
  }
}

function renderTasks() {
  const queueBox = $('#taskQueueList');
  const agentWrap = $('#taskAgentWrap');
  const badge = $('#taskBadge');
  const queue = Array.isArray(state.taskQueue) ? state.taskQueue : [];
  const agentTodos = Array.isArray(state.todos) ? state.todos : [];
  const openQueue = queue.filter((t) => t && t.status !== 'completed').length;
  const openAgent = agentTodos.filter((t) => t && t.status !== 'completed').length;
  const totalOpen = openQueue + openAgent;
  if (badge) {
    badge.textContent = String(totalOpen);
    badge.classList.toggle('hidden', !totalOpen);
  }
  renderChatQueue();

  if (queueBox) {
    queueBox.innerHTML = '';
    if (!queue.length) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = 'No tasks yet. Add tasks one by one above - each gets an ID and completion status.';
      queueBox.appendChild(empty);
    } else {
      const doneCount = queue.filter((t) => t && t.status === 'completed').length;
      const meta = document.createElement('div');
      meta.className = 'cp-meta queue-meta';
      const left = document.createElement('span');
      left.textContent = `Tasks: ${doneCount}/${queue.length} done${openQueue ? ` • ${openQueue} open` : ''}`;
      meta.appendChild(left);
      if (doneCount > 0) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'link-btn small-link';
        clearBtn.id = 'clearDoneTasks';
        clearBtn.textContent = 'Clear done';
        meta.appendChild(clearBtn);
      }
      queueBox.appendChild(meta);

      const list = document.createElement('div');
      list.className = 'todo-list queue-list task-list';
      for (const t of queue) {
        const status = t && t.status === 'completed' ? 'completed' : (t && t.status === 'in_progress' ? 'in_progress' : 'pending');
        const idNum = t && t.id != null ? t.id : '';
        const idLabel = idNum !== '' ? `#${idNum}` : '';
        const row = document.createElement('div');
        row.className = `task-row todo-item qtask ${status === 'completed' ? 'done completed' : status === 'in_progress' ? 'active in_progress' : 'pending'}`;
        row.dataset.taskId = String(idNum);
        row.innerHTML = `
          <button type="button" class="task-mark" data-qact="toggle" title="${status === 'completed' ? 'Mark pending' : 'Mark completed'}" aria-label="Toggle task">${status === 'completed' ? icon('check') : ''}</button>
          <span class="task-text"></span>
          <span class="task-meta-id">${esc(idLabel)}</span>
          <span class="task-row-actions">
            <button type="button" class="icon-btn tiny" data-qact="progress" title="${status === 'in_progress' ? 'Mark pending' : 'Mark in progress'}">${icon('play')}</button>
            <button type="button" class="icon-btn tiny danger" data-qact="remove" title="Remove">${icon('x')}</button>
          </span>`;
        const textEl = row.querySelector('.task-text');
        if (textEl) textEl.textContent = String((t && t.content) || '');
        list.appendChild(row);
      }
      queueBox.appendChild(list);
    }
  }

  if (agentWrap) {
    if (!agentTodos.length) {
      agentWrap.classList.add('hidden');
      agentWrap.innerHTML = '';
    } else {
      agentWrap.classList.remove('hidden');
      const doneCount = agentTodos.filter((t) => t && t.status === 'completed').length;
      const openCount = agentTodos.length - doneCount;
      agentWrap.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'cp-subhead';
      head.textContent = `Agent tasks: ${doneCount}/${agentTodos.length} done${openCount ? ` • ${openCount} open` : ''}`;
      agentWrap.appendChild(head);
      const list = document.createElement('div');
      list.className = 'todo-list task-list';
      for (const todo of agentTodos) {
        const status = todo && todo.status === 'completed' ? 'completed' : (todo && todo.status === 'in_progress' ? 'in_progress' : 'pending');
        const item = document.createElement('div');
        item.className = `task-row todo-item ${status === 'completed' ? 'done completed' : status === 'in_progress' ? 'active in_progress' : 'pending'}`;
        item.innerHTML = `<span class="task-mark static">${status === 'completed' ? icon('check') : ''}</span><span class="task-text"></span>`;
        const textEl = item.querySelector('.task-text');
        if (textEl) textEl.textContent = String((todo && (todo.content || todo.title || todo.text)) || '');
        list.appendChild(item);
      }
      agentWrap.appendChild(list);
    }
  }
}

/* ------------------------------------------------------------------ approvals */

function enqueueApproval(sessionId, approval) {
  state.approvalQueue.push({ sessionId, approval });
  if (!state.approvalActive) showNextApproval();
}

function showNextApproval() {
  const next = state.approvalQueue.shift();
  if (!next) {
    state.approvalActive = null;
    hideModal('approvalModal');
    return;
  }
  state.approvalActive = next;
  const { approval } = next;
  const kindLabel = approval.kind === 'command' ? 'Shell command' : approval.kind === 'write' ? 'File change' : 'Tool use';
  $('#approvalTitle').textContent = approval.title || 'Permission needed';
  $('#approvalSubtitle').textContent = 'Review what the agent wants to do, then allow or deny.';
  $('#approvalKind').textContent = kindLabel;
  $('#approvalDetail').textContent = approval.detail || JSON.stringify(approval, null, 2);
  showModal('approvalModal');
}

function respondApproval(approved, always) {
  const active = state.approvalActive;
  if (!active) return;
  api.respondApproval({
    sessionId: active.sessionId,
    id: active.approval.id,
    kind: active.approval.kind,
    approved,
    always: Boolean(always)
  }).catch(() => {});
  state.approvalActive = null;
  hideModal('approvalModal');
  showNextApproval();
}

/* ------------------------------------------------------------------ composer */

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10 * 1024 ? 1 : 0) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
  return (b / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function renderAttachments() {
  const box = $('#attachments');
  if (!box) return;
  box.innerHTML = '';
  if (!state.attachments.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  state.attachments.forEach((file, idx) => {
    const chip = document.createElement('span');
    chip.className = 'attach-chip';
    chip.innerHTML = `${icon('attach')}<span class="aname"></span><span class="asize">${esc(formatBytes(file.size))}</span><button type="button" class="attach-remove" title="Remove">${icon('x')}</button>`;
    chip.querySelector('.aname').textContent = file.name || 'file';
    chip.title = file.name || 'file';
    chip.querySelector('.attach-remove').addEventListener('click', () => {
      state.attachments.splice(idx, 1);
      renderAttachments();
    });
    box.appendChild(chip);
  });
}

async function fileToTextAttachment(file) {
  const name = file.name || 'file';
  const size = file.size || 0;
  const type = file.type || '';
  const ext = (name.split('.').pop() || '').toLowerCase();
  const textExt = new Set(['txt','md','markdown','csv','tsv','json','jsonl','xml','yml','yaml','toml','ini','cfg','conf','env','log','html','htm','css','scss','sass','less','js','mjs','cjs','jsx','ts','tsx','py','rb','php','java','kt','kts','go','rs','c','h','cpp','hpp','cc','cs','swift','sh','bash','zsh','ps1','bat','cmd','sql','graphql','gql','vue','svelte','prisma','proto','dart','r','lua','pl','scala','ex','exs','erl','hs','clj','tf','dockerfile','makefile','gitignore','editorconfig','properties','gradle']);
  const isText = (type && (type.startsWith('text/') || /json|xml|javascript|typescript|x-sh|csv|yaml|toml/.test(type))) || textExt.has(ext);
  const isImage = (type && type.startsWith('image/')) || ['png','jpg','jpeg','gif','webp','bmp','svg','heic','heif','avif'].includes(ext);
  const maxText = 600 * 1024; // 600 KB inline
  const maxImage = 8 * 1024 * 1024; // 8 MB inline for analysis
  const meta = { name, size, type: type || (isImage ? `image/${ext || 'png'}` : '') };

  if (isImage) {
    if (size > maxImage) {
      return { meta, text: `[Attached image: ${name} (${formatBytes(size)}). Image is too large to analyze inline; place it in the workspace if needed.]` };
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not read image'));
        reader.readAsDataURL(file);
      });
      if (dataUrl && /^data:image\//i.test(dataUrl)) {
        return { meta: { ...meta, kind: 'image' }, text: `[Attached image: ${name} (${formatBytes(size)})]`, dataUrl };
      }
    } catch {
      /* fall through */
    }
    return { meta, text: `[Attached image: ${name} (${formatBytes(size)}, ${meta.type}). Could not read image data; place it in the workspace if you need it analyzed.]` };
  }

  if (isText) {
    if (size > maxText) {
      return { meta, text: `[Attached file: ${name} (${formatBytes(size)}, ${type || ext || 'text'}) - too large to include inline. Please ask the user to place it in the workspace for reading.]` };
    }
    const raw = await file.text();
    const clipped = raw.length > 120000 ? raw.slice(0, 120000) + `\n...[truncated ${raw.length - 120000} chars]` : raw;
    return { meta, text: `--- Attached file: ${name} (${formatBytes(size)}) ---\n${clipped}\n--- End of ${name} ---` };
  }
  return { meta, text: `[Attached file: ${name} (${formatBytes(size)}, ${type || ext || 'binary/unknown'}). Binary/unsupported for inline text; ask the user to place it in the workspace if you need to read or process it.]` };
}

async function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  for (const f of files) {
    state.attachments.push(f);
  }
  renderAttachments();
  toast(`${files.length} file${files.length === 1 ? '' : 's'} imported`, 'ok');
}

async function send() {
  const input = $('#input');
  const text = input.value.trim();
  const attachments = [...state.attachments];
  if (!text && !attachments.length) return;

  if (text.startsWith('/') && !attachments.length && handleSlash(text)) {
    input.value = '';
    autoGrow();
    return;
  }

  if (!state.current) {
    const created = await newSession(state.settings.lastWorkspace, { silent: true });
    if (!created) {
      toast('Open a project folder first', 'err');
      return;
    }
  }

  if (!state.current.workspace) {
    toast('Open a project folder first', 'err');
    openWorkspacePicker();
    return;
  }

  if (state.running.has(state.current.id)) {
    toast('Lucas AI is already working in this session');
    return;
  }

  const sessionId = state.current.id;
  const display = text || (attachments.length ? `Imported ${attachments.length} file${attachments.length === 1 ? '' : 's'}` : '');

  let payloadText = text;
  let attachMeta = [];
  let images = [];
  if (attachments.length) {
    try {
      const parts = await Promise.all(attachments.map(fileToTextAttachment));
      attachMeta = parts.map((p) => p.meta);
      images = parts.filter((p) => p && p.dataUrl).map((p) => ({
        name: p.meta && p.meta.name ? p.meta.name : 'image',
        type: p.meta && p.meta.type ? p.meta.type : 'image/png',
        size: p.meta && p.meta.size ? p.meta.size : 0,
        dataUrl: p.dataUrl
      }));
      const block = parts.map((p) => p.text).filter(Boolean).join('\n\n');
      payloadText = text ? `${text}\n\n${block}` : block;
    } catch (err) {
      toast(err.message || 'Could not read attached files', 'err');
      return;
    }
  }

  input.value = '';
  state.attachments = [];
  renderAttachments();
  autoGrow();

  state.current.messages = state.current.messages || [];
  state.current.messages.push({ role: 'user', content: payloadText, display, attachments: attachMeta });
  if (!state.current.title || state.current.title === 'New session') {
    state.current.title = (display || 'Attachment').replace(/\s+/g, ' ').slice(0, 64);
    renderHeader();
  }
  renderMessages();
  scrollBottom(true);

  try {
    const result = await api.send({ sessionId, text: payloadText, display, attachments: attachMeta, images });
    if (!result || !result.ok) {
      state.current.messages.pop();
      renderMessages();
      toast((result && result.error) || 'Could not start the agent', 'err');
    } else {
      renderChatQueue();
    }
  } catch (err) {
    state.current.messages.pop();
    renderMessages();
    toast((err && err.message) || 'Could not start the agent', 'err');
  }
}

function handleSlash(text) {
  const command = text.split(/\s+/)[0].toLowerCase();
  switch (command) {
    case '/help':
      toast('Commands: /new, /stop, /clear, /help');
      return true;
    case '/new':
    case '/clear':
      newSession(state.current ? state.current.workspace : null, { silent: true });
      return true;
    case '/stop':
      if (state.current) api.stop(state.current.id);
      return true;
    default:
      return false;
  }
}

/* ------------------------------------------------------------------ workspace menu */

/* ------------------------------------------------------------------ settings */

function shortcutRow(label, keys) {
  const parts = String(keys).split('+').map((k) => k.trim()).filter(Boolean);
  const rendered = parts.map((k) => `<span class="kbd">${esc(k)}</span>`).join('<span class="kbd-plus">+</span>');
  return `<div class="shortcut-item"><span class="sc-label">${esc(label)}</span><span class="shortcut-keys">${rendered}</span></div>`;
}



async function refreshExtensionsStatus({ silent = false, rerender = false } = {}) {
  if (!api || typeof api.getExtensions !== 'function') return;
  if (state.extLoading) return;
  state.extLoading = true;
  try {
    const data = await api.getExtensions();
    state.extensions = data.extensions || state.extensions || null;
    state.extStatus = {
      skills: Array.isArray(data.skills) ? data.skills : [],
      plugins: Array.isArray(data.plugins) ? data.plugins : []
    };
    if (rerender) {
      const sm = $('#settingsModal');
      if (sm && !sm.classList.contains('hidden')) renderSettings(state.settingsFocus || 'general');
    }
  } catch (err) {
    if (!silent) toast(err.message || 'Could not load extensions', 'err');
  } finally {
    state.extLoading = false;
  }
}

function jsonSafeParse(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch (err) { return { ok: false, error: err && err.message ? err.message : 'Invalid JSON' }; }
}



function renderSkillsSection() {
  const ext = state.extensions || { skills: { enabled: true, extraPaths: [], disabled: [] } };
  const cfg = ext.skills || { enabled: true, extraPaths: [], disabled: [] };
  const enabledGlobal = cfg.enabled !== false;
  const skills = Array.isArray(state.extStatus && state.extStatus.skills) ? state.extStatus.skills : [];
  const disabledSet = new Set(Array.isArray(cfg.disabled) ? cfg.disabled : []);
  const listHtml = skills.length ? skills.map((s) => {
    const on = !disabledSet.has(s.id) && s.enabled !== false;
    return '<div class="ext-item">' +
      '<div class="ext-item-main">' +
        '<div class="ext-item-head"><span class="ext-name">' + esc(s.name || s.id) + '</span><span class="pill ' + (on ? 'ok' : 'off') + '">' + (on ? 'Enabled' : 'Disabled') + '</span><span class="pill">' + esc(s.scope || 'global') + '</span></div>' +
        '<div class="ext-desc">' + esc(s.description || '') + '</div>' +
        '<div class="ext-meta mono">' + esc(s.path || '') + '</div>' +
      '</div>' +
      '<div class="ext-item-actions"><label class="ext-check"><input type="checkbox" data-action="skill-toggle" data-id="' + esc(s.id) + '" ' + (on ? 'checked' : '') + '/> Use</label></div>' +
    '</div>';
  }).join('') : '<div class="ext-empty">No skills discovered. Add SKILL.md skills in ~/.lucidcode/skills, ~/.claude/skills, ~/.cursor/skills, ~/.codex/skills, workspace .lucidcode/.claude/.cursor/.opencode/skills, or set extra paths below.</div>';

  const extra = Array.isArray(cfg.extraPaths) ? cfg.extraPaths.join('\n') : '';
  return '<div class="set-section" id="settings-skills">' +
    '<h3>' + icon('files') + ' Skills</h3>' +
    '<div class="s-desc" style="margin-bottom:10px;">Skills are reusable instruction/workflow files (e.g. SKILL.md). Lucas AI discovers and can load them from common locations across platforms and from your workspace.</div>' +
    '<div class="setting-row">' +
      '<div class="s-left"><div class="s-label">Enable skills</div><div class="s-desc">Allow discovery and use of skills.</div></div>' +
      '<div class="s-right"><label class="ext-check"><input type="checkbox" data-action="skills-global-toggle" ' + (enabledGlobal ? 'checked' : '') + '/> Enabled</label><button type="button" class="btn small" data-action="skills-rescan">' + icon('refresh') + ' Rescan</button></div>' +
    '</div>' +
    '<div class="field" style="margin-top:10px;">' +
      '<span>Extra skill folders (one path per line)</span>' +
      '<textarea class="ext-textarea small" id="skillsExtraPaths" spellcheck="false" placeholder="C:\\path\\to\\skills">' + esc(extra) + '</textarea>' +
      '<div style="margin-top:6px;"><button type="button" class="btn small" data-action="skills-save-paths">Save paths</button></div>' +
    '</div>' +
    '<div class="ext-list">' + listHtml + '</div>' +
  '</div>';
}

function renderPluginsSection() {
  const ext = state.extensions || { plugins: { enabled: true, extraPaths: [], disabled: [] } };
  const cfg = ext.plugins || { enabled: true, extraPaths: [], disabled: [] };
  const enabledGlobal = cfg.enabled !== false;
  const plugins = Array.isArray(state.extStatus && state.extStatus.plugins) ? state.extStatus.plugins : [];
  const disabledSet = new Set(Array.isArray(cfg.disabled) ? cfg.disabled : []);
  const listHtml = plugins.length ? plugins.map((p) => {
    const on = !disabledSet.has(p.id) && p.enabled !== false;
    const err = p.error ? '<div class="ext-error">' + esc(String(p.error).slice(0, 300)) + '</div>' : '';
    const tools = typeof p.toolCount === 'number' ? '<div class="ext-meta">Tools: ' + p.toolCount + '</div>' : '';
    return '<div class="ext-item">' +
      '<div class="ext-item-main">' +
        '<div class="ext-item-head"><span class="ext-name">' + esc(p.name || p.id) + '</span><span class="pill ' + (on ? 'ok' : 'off') + '">' + (on ? 'Enabled' : 'Disabled') + '</span><span class="pill">' + esc(p.scope || 'global') + '</span></div>' +
        '<div class="ext-desc">' + esc(p.description || '') + (p.version ? ' <span class="mono">v' + esc(p.version) + '</span>' : '') + '</div>' +
        tools +
        '<div class="ext-meta mono">' + esc(p.entry || p.path || '') + '</div>' +
        err +
      '</div>' +
      '<div class="ext-item-actions"><label class="ext-check"><input type="checkbox" data-action="plugin-toggle" data-id="' + esc(p.id) + '" ' + (on ? 'checked' : '') + '/> Use</label></div>' +
    '</div>';
  }).join('') : '<div class="ext-empty">No plugins discovered. Place plugins in ~/.lucidcode/plugins or workspace .lucidcode/plugins (folder with plugin.json + index.js exporting tools and execute, or a standalone .js).</div>';

  const extra = Array.isArray(cfg.extraPaths) ? cfg.extraPaths.join('\n') : '';
  return '<div class="set-section" id="settings-plugins">' +
    '<h3>' + icon('puzzle') + ' Plugins</h3>' +
    '<div class="s-desc" style="margin-bottom:10px;">Local plugins can add custom tools Lucas AI can use (with your approval). Discovered from standard locations and extra folders across platforms.</div>' +
    '<div class="setting-row">' +
      '<div class="s-left"><div class="s-label">Enable plugins</div><div class="s-desc">Allow loading and use of plugin tools.</div></div>' +
      '<div class="s-right"><label class="ext-check"><input type="checkbox" data-action="plugins-global-toggle" ' + (enabledGlobal ? 'checked' : '') + '/> Enabled</label><button type="button" class="btn small" data-action="plugins-rescan">' + icon('refresh') + ' Rescan</button></div>' +
    '</div>' +
    '<div class="field" style="margin-top:10px;">' +
      '<span>Extra plugin folders (one path per line)</span>' +
      '<textarea class="ext-textarea small" id="pluginsExtraPaths" spellcheck="false" placeholder="C:\\path\\to\\plugins">' + esc(extra) + '</textarea>' +
      '<div style="margin-top:6px;"><button type="button" class="btn small" data-action="plugins-save-paths">Save paths</button></div>' +
    '</div>' +
    '<div class="ext-list">' + listHtml + '</div>' +
  '</div>';
}


function renderSettings(focus = 'general') {
  const body = $('#settingsBody');
  if (!body) return;
  const theme = state.theme === 'light' ? 'Light' : 'Dark';
  const online = state.router && state.router.online;
  const routerPill = online
    ? '<span class="pill ok" title="Connected network" aria-label="Connected network">&nbsp;</span>'
    : '<span class="pill off" title="Disconnected network" aria-label="Disconnected network">&nbsp;</span>';
  const sessionsCount = Array.isArray(state.sessions) ? state.sessions.length : 0;
  const ws = (state.current && state.current.workspace) || (state.settings && state.settings.lastWorkspace) || 'None';
  const lastWs = (state.settings && state.settings.lastWorkspace) || 'None';
  const version = esc(state.version || '1.0.1');
  const platform = esc(state.platform || navigator.platform || 'Unknown');
  const themeIcon = state.theme === 'light' ? 'moon' : 'sun';
  const themeAction = state.theme === 'light' ? 'Switch to dark' : 'Switch to light';
  const autoReads = state.settings && state.settings.autoApproveReads !== false;

  const devPhoto = 'assets/Aniketh.jpg';
  state.settingsFocus = focus;
  const skillsHtml = renderSkillsSection();
  const pluginsHtml = renderPluginsSection();
  body.innerHTML = `
    <div class="set-section" id="settings-general">
      <h3>${icon('sliders')} Preferences</h3>
      <div class="setting-row">
        <div class="s-left">
          <div class="s-label">Theme</div>
          <div class="s-desc">Choose light or dark appearance. Your choice is saved and applied on restart.</div>
        </div>
        <div class="s-right">
          <span class="pill" id="settingsThemeLabel">${esc(theme)} mode</span>
          <button type="button" class="btn small" id="settingsThemeToggle">${icon(themeIcon)} ${esc(themeAction)}</button>
        </div>
      </div>
      <div class="setting-row">
        <div class="s-left">
          <div class="s-label">Auto-approve read actions</div>
          <div class="s-desc">${autoReads ? 'Reading files and searching the workspace can run without asking each time.' : 'Read actions may ask for approval depending on the task.'}</div>
        </div>
        <div class="s-right">${autoReads ? '<span class="pill ok">Enabled</span>' : '<span class="pill off">Disabled</span>'}</div>
      </div>
    </div>

    ${skillsHtml}
    ${pluginsHtml}

    <div class="set-section" id="settings-shortcuts">
      <h3>${icon('files')} Keyboard shortcuts</h3>
      <div class="shortcut-list">
        ${shortcutRow('New session', 'Ctrl+N')}
        ${shortcutRow('Open folder / workspace menu', 'Ctrl+O')}
        ${shortcutRow('Toggle sidebar', 'Ctrl+B')}
        ${shortcutRow('Toggle files & tasks panel', 'Ctrl+J')}
        ${shortcutRow('Open or close settings', 'Ctrl+,')}
        ${shortcutRow('Toggle theme', 'Ctrl+Shift+T')}
        ${shortcutRow('Focus message box', 'Ctrl+L')}
        ${shortcutRow('Send message', 'Enter / Ctrl+Enter')}
        ${shortcutRow('New line in message', 'Shift+Enter')}
        ${shortcutRow('Stop current task / close dialogs', 'Esc')}
        ${shortcutRow('Show shortcuts & info', '?')}
      </div>
      <div class="s-desc" style="margin-top:10px;">Tip: on macOS, use <span class="kbd">Cmd</span> in place of <span class="kbd">Ctrl</span> where supported.</div>
    </div>

    <div class="set-section" id="settings-about">
      <h3>${icon('chat')} About &amp; Help</h3>
      <div class="about-card">
        <img class="about-photo" src="${devPhoto}" alt="Aniketh Dey" />
        <div class="about-main">
          <div class="about-name">Lucas AI</div>
          <div class="about-ver">v${version}</div>
          <div class="about-dev">Developed by <strong>Aniketh Dey</strong></div>
        </div>
      </div>
      <div class="info-grid" style="margin-top:12px;">
        <div class="ik">App</div><div class="iv">LucidCode</div>
        <div class="ik">Agent</div><div class="iv">Lucas AI</div>
        <div class="ik">Version</div><div class="iv">v${version}</div>
        <div class="ik">Developer</div><div class="iv">Aniketh Dey</div>
        <div class="ik">Contact</div><div class="iv"><button type="button" class="link-btn" data-copy-email="deyaniketh320@gmail.com">deyaniketh320@gmail.com</button></div>
        <div class="ik">Help &amp; Support</div><div class="iv">For help or support, contact <button type="button" class="link-btn" data-copy-email="deyaniketh320@gmail.com">deyaniketh320@gmail.com</button></div>
        <div class="ik">Platform</div><div class="iv">${platform}</div>
        <div class="ik">Connection</div><div class="iv">${routerPill}</div>
        <div class="ik">Current workspace</div><div class="iv">${esc(ws)}</div>
        <div class="ik">Last workspace</div><div class="iv">${esc(lastWs)}</div>
        <div class="ik">Sessions</div><div class="iv">${esc(String(sessionsCount))}</div>
      </div>
    </div>
  `;

  const toggle = $('#settingsThemeToggle', body);
  if (toggle) {
    toggle.addEventListener('click', () => {
      toggleTheme();
      renderSettings(focus);
    });
  }

  const target = body.querySelector(`#settings-${focus}`) || body.querySelector('.set-section');
  if (target && typeof target.scrollIntoView === 'function') {
    try { target.scrollIntoView({ block: 'start' }); } catch { /* ignore */ }
  }
}

function openSettings(focus = 'general') {
  renderSettings(focus);
  showModal('settingsModal');
  refreshExtensionsStatus({ silent: true, rerender: true });
}

function renderWorkspaceMenu() {
  const menu = $('#workspaceMenu');
  menu.innerHTML = '';
  const current = (state.current && state.current.workspace) || state.settings.lastWorkspace;
  if (state.workspaces.length) {
    for (const dir of state.workspaces) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menu-item';
      item.innerHTML = `${icon('folder')}<span class="tname">${esc(basename(dir) || dir)}</span><span class="path">${esc(dir)}</span>`;
      item.addEventListener('click', () => {
        menu.classList.add('hidden');
        if (current === dir) return;
        newSession(dir);
      });
      menu.appendChild(item);
    }
    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    menu.appendChild(sep);
  }
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'menu-item';
  open.innerHTML = `${icon('plus')}<span>Open folder...</span>`;
  open.addEventListener('click', () => {
    menu.classList.add('hidden');
    openWorkspacePicker();
  });
  menu.appendChild(open);
}

/* ------------------------------------------------------------------ wiring */

function bindStaticEvents() {
  // Sidebar
  $('#newChatBtn').addEventListener('click', () => newSession(null));
  $('#collapseBtn').addEventListener('click', toggleSidebar);
  $('#sidebarToggle').addEventListener('click', toggleSidebar);
  const queueBtn = $('#queueBtn');
  if (queueBtn) {
    queueBtn.addEventListener('click', () => {
      state.queueOpen = !state.queueOpen;
      renderChatQueue();
    });
  }
  const chatQueue = $('#chatQueue');
  if (chatQueue) {
    chatQueue.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-cqact]');
      if (!btn) return;
      const act = btn.getAttribute('data-cqact');
      if (act === 'close') {
        state.queueOpen = false;
        renderChatQueue();
        return;
      }
      if (!state.current) return;
      const item = event.target.closest('.cq-item');
      const tid = item && item.dataset.taskId ? Number(item.dataset.taskId) : NaN;
      if (!Number.isFinite(tid)) return;
      const q = Array.isArray(state.taskQueue) ? state.taskQueue : [];
      const cur = q.find((x) => x && Number(x.id) === tid);
      if (!cur && act !== 'remove') return;
      try {
        if (act === 'toggle') {
          const nextStatus = cur.status === 'completed' ? 'pending' : 'completed';
          const r = await api.updateTask({ sessionId: state.current.id, taskId: tid, patch: { status: nextStatus } });
          if (r && Array.isArray(r.queue)) state.taskQueue = r.queue;
          renderTasks();
        } else if (act === 'remove') {
          const r = await api.removeTask({ sessionId: state.current.id, taskId: tid });
          if (r && Array.isArray(r.queue)) state.taskQueue = r.queue;
          renderTasks();
        }
      } catch (err) {
        toast((err && err.message) || 'Could not update task', 'err');
      }
    });
  }
  $('#workspaceBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    renderWorkspaceMenu();
    $('#workspaceMenu').classList.toggle('hidden');
  });
  $('#composerFolder').addEventListener('click', () => {
    renderWorkspaceMenu();
    const menu = $('#workspaceMenu');
    if (menu.classList.contains('hidden')) menu.classList.remove('hidden');
    else menu.classList.add('hidden');
  });

  // Titlebar
  $('#settingsBtn').addEventListener('click', () => openSettings());
  $('#themeBtn').addEventListener('click', toggleTheme);
  $('#contextToggle').addEventListener('click', () => {
    state.contextOpen = !state.contextOpen;
    $('#contextPanel').classList.toggle('hidden', !state.contextOpen);
    if (state.contextOpen) {
      applyContextTab();
      if (state.current && state.current.workspace) loadTree(state.current.workspace, { silent: true });
      renderTasks();
    }
  });
  $('#refreshTree').addEventListener('click', () => {
    if (state.current && state.current.workspace) {
      loadTree(state.current.workspace);
      toast('Files refreshed', 'ok');
    } else {
      toast('Open a project folder first', 'err');
    }
  });

  // Service status
  $('#routerStatusRow').addEventListener('click', async () => {
    const row = $('#routerStatusRow');
    if (!row) return;
    row.disabled = true;
    row.title = 'Checking...';
    try {
      if (state.router && state.router.online) {
        const status = await api.routerStatus(true).catch(() => null);
        if (status) state.router = status;
      } else {
        const status = await api.startRouter().catch(() => null);
        if (status) state.router = status;
      }
    } catch {
      /* ignore */
    } finally {
      row.disabled = false;
      updateRouterUI();
      updateWelcomeState();
    }
  });

  // Welcome
  $('#welcomeOpenFolder').addEventListener('click', openWorkspacePicker);
  for (const btn of $$('.suggest')) {
    btn.addEventListener('click', () => {
      const input = $('#input');
      input.value = btn.dataset.prompt || '';
      autoGrow();
      input.focus();
    });
  }

  // Composer
  const input = $('#input');
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  $('#sendBtn').addEventListener('click', send);
  $('#stopBtn').addEventListener('click', async () => {
    if (state.current) {
      await api.stop(state.current.id);
      toast('Stopping...');
    }
  });

  // Attachments
  const fileInput = $('#fileInput');
  const attachBtn = $('#attachBtn');
  if (attachBtn && fileInput) {
    attachBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { fileInput.value = ''; } catch { /* ignore */ }
      try {
        fileInput.click();
      } catch {
        toast('Could not open file picker', 'err');
      }
    });
    fileInput.addEventListener('change', async () => {
      try {
        if (fileInput.files && fileInput.files.length) {
          await addFiles(fileInput.files);
        }
      } catch (err) {
        toast(err.message || 'Could not attach files', 'err');
      } finally {
        try { fileInput.value = ''; } catch { /* ignore */ }
      }
    });
  }
  const composer = $('#composer');
  if (composer) {
    composer.addEventListener('dragover', (e) => {
      e.preventDefault();
      composer.classList.add('drag-over');
    });
    composer.addEventListener('dragleave', (e) => {
      if (!composer.contains(e.relatedTarget)) composer.classList.remove('drag-over');
    });
    composer.addEventListener('drop', async (e) => {
      e.preventDefault();
      composer.classList.remove('drag-over');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        await addFiles(e.dataTransfer.files);
      }
    });
  }
  window.addEventListener('paste', async (e) => {
    if (!e.clipboardData || !e.clipboardData.files || !e.clipboardData.files.length) return;
    const active = document.activeElement;
    if (active && (active.id === 'input' || (active.closest && active.closest('#composer')))) {
      e.preventDefault();
      await addFiles(e.clipboardData.files);
    }
  });

  // Modals close
  for (const btn of $$('[data-close]')) {
    btn.addEventListener('click', () => hideModal(btn.dataset.close));
  }
  for (const modal of $$('.modal')) {
    modal.addEventListener('mousedown', (event) => {
      if (event.target === modal && modal.id !== 'approvalModal') hideModal(modal.id);
    });
  }

  // Approval
  $('#allowBtn').addEventListener('click', () => respondApproval(true, false));
  $('#alwaysBtn').addEventListener('click', () => respondApproval(true, true));
  $('#denyBtn').addEventListener('click', () => respondApproval(false, false));

  // Tasks panel (user queue)
  const taskAddBtn = $('#taskAddBtn');
  if (taskAddBtn) taskAddBtn.addEventListener('click', () => addQueuedTask());
  const taskInput = $('#taskInput');
  if (taskInput) {
    taskInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addQueuedTask();
      }
    });
  }
  const addTaskBtn = $('#taskAddBtn');
  if (addTaskBtn) {
    addTaskBtn.addEventListener('click', (e) => {
      e.preventDefault();
      addQueuedTask();
    });
  }
  const cpTasks = $('#cpTasks');
  if (cpTasks) {
    cpTasks.addEventListener('click', async (e) => {
      const clearBtn = e.target.closest('#clearDoneTasks');
      if (clearBtn) { e.preventDefault(); await clearDoneQueuedTasks(); return; }
      const actBtn = e.target.closest('[data-qact]');
      if (!actBtn) return;
      const row = actBtn.closest('.qtask');
      if (!row) return;
      const taskId = row.dataset.taskId;
      const act = actBtn.getAttribute('data-qact');
      const queue = Array.isArray(state.taskQueue) ? state.taskQueue : [];
      const item = queue.find((t) => String(t.id) === String(taskId));
      if (act === 'remove') {
        await removeQueuedTask(taskId);
      } else if (act === 'progress') {
        await updateQueuedTask(taskId, { status: item && item.status === 'in_progress' ? 'pending' : 'in_progress' });
      } else if (act === 'toggle') {
        await updateQueuedTask(taskId, { status: item && item.status === 'completed' ? 'pending' : 'completed' });
      }
    });
  }

  // File modal
  const filePreviewToggle = $('#filePreviewToggle');
  if (filePreviewToggle) {
    filePreviewToggle.addEventListener('click', (e) => {
      const btn = e.target.closest('.ptab');
      if (!btn || !state.previewFile) return;
      const mode = btn.dataset.mode;
      if (mode === 'preview') renderFilePreview(state.previewFile.path, state.previewFile.content);
      else showFileCodeView();
    });
  }
  $('#fileReveal').addEventListener('click', () => {
    if (state.current) api.revealFile(state.current.workspace, $('#filePath').textContent);
  });
  $('#fileOpen').addEventListener('click', () => {
    if (state.current) api.openFile(state.current.workspace, $('#filePath').textContent);
  });

  // Settings (delegated for dynamic content)
  const settingsBody = $('#settingsBody');
  if (settingsBody) {
    settingsBody.addEventListener('change', async (e) => {
      const t = e.target;
      if (!t) return;
      const action = t.getAttribute('data-action');
      try {
        if (action === 'skill-toggle') {
          const id = t.getAttribute('data-id');
          const ext = state.extensions || { skills: { enabled: true, extraPaths: [], disabled: [] } };
          const skills = { ...(ext.skills || { enabled: true, extraPaths: [], disabled: [] }) };
          const disabled = new Set(Array.isArray(skills.disabled) ? skills.disabled : []);
          if (t.checked) disabled.delete(id); else disabled.add(id);
          skills.disabled = Array.from(disabled);
          state.extensions = await api.saveExtensions({ skills });
          await refreshExtensionsStatus({ silent: true, rerender: true });
        } else if (action === 'skills-global-toggle') {
          const ext = state.extensions || { skills: {} };
          const skills = { ...(ext.skills || {}), enabled: !!t.checked };
          state.extensions = await api.saveExtensions({ skills });
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast(t.checked ? 'Skills enabled' : 'Skills disabled', 'ok');
        } else if (action === 'plugin-toggle') {
          const id = t.getAttribute('data-id');
          const ext = state.extensions || { plugins: { enabled: true, extraPaths: [], disabled: [] } };
          const plugins = { ...(ext.plugins || { enabled: true, extraPaths: [], disabled: [] }) };
          const disabled = new Set(Array.isArray(plugins.disabled) ? plugins.disabled : []);
          if (t.checked) disabled.delete(id); else disabled.add(id);
          plugins.disabled = Array.from(disabled);
          state.extensions = await api.saveExtensions({ plugins });
          await refreshExtensionsStatus({ silent: true, rerender: true });
        } else if (action === 'plugins-global-toggle') {
          const ext = state.extensions || { plugins: {} };
          const plugins = { ...(ext.plugins || {}), enabled: !!t.checked };
          state.extensions = await api.saveExtensions({ plugins });
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast(t.checked ? 'Plugins enabled' : 'Plugins disabled', 'ok');
        }
      } catch (err) {
        toast(err.message || 'Could not update extensions', 'err');
      }
    });
    settingsBody.addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('[data-copy-email]');
      if (copyBtn) {
        const email = copyBtn.getAttribute('data-copy-email') || copyBtn.textContent || '';
        if (email) copyText(String(email).trim());
        toast('Email copied', 'ok');
        return;
      }
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.getAttribute('data-action');
      try {
        if (action === 'skills-rescan') {
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast('Skills rescanned', 'ok');
        } else if (action === 'plugins-rescan') {
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast('Plugins rescanned', 'ok');
        } else if (action === 'skills-save-paths') {
          const ta = $('#skillsExtraPaths', settingsBody);
          const lines = String(ta ? ta.value : '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const ext = state.extensions || { skills: {} };
          state.extensions = await api.saveExtensions({ skills: { ...(ext.skills || {}), extraPaths: lines } });
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast('Skill paths saved', 'ok');
        } else if (action === 'plugins-save-paths') {
          const ta = $('#pluginsExtraPaths', settingsBody);
          const lines = String(ta ? ta.value : '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const ext = state.extensions || { plugins: {} };
          state.extensions = await api.saveExtensions({ plugins: { ...(ext.plugins || {}), extraPaths: lines } });
          await refreshExtensionsStatus({ silent: true, rerender: true });
          toast('Plugin paths saved', 'ok');
        }
      } catch (err) {
        toast(err.message || 'Action failed', 'err');
      }
    });
  }

  // Delegated clicks in messages
  $('#messages').addEventListener('click', (event) => {
    const copy = event.target.closest('.code-copy');
    if (copy) {
      const code = copy.closest('.code-block').querySelector('pre code');
      copyText(code ? code.textContent : '');
      return;
    }
    const copyMsg = event.target.closest('[data-copy-msg]');
    if (copyMsg) {
      const main = copyMsg.closest('.assistant-main');
      const mdEl = main ? main.querySelector('.md') : null;
      const text = mdEl ? mdEl.innerText : '';
      if (text) copyText(text);
      return;
    }
    const link = event.target.closest('a[href]');
    if (link) {
      event.preventDefault();
      const href = link.getAttribute('href') || '';
      if (/^https?:/i.test(href)) {
        if (typeof api.openExternal === 'function') api.openExternal(href);
        else if (typeof api.openUrl === 'function') api.openUrl(href);
      }
    }
  });

  // Context panel tabs
  for (const tab of $$('.cp-tab')) {
    tab.addEventListener('click', () => {
      state.contextTab = tab.dataset.tab === 'tasks' ? 'tasks' : 'files';
      applyContextTab();
    });
  }
  applyContextTab();

  // Data panel toggle on narrow screens
  if (window.innerWidth < 1180) {
    state.contextOpen = false;
    $('#contextPanel').classList.add('hidden');
  }

  // Keyboard
  document.addEventListener('keydown', (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = (event.key || '').toLowerCase();
    const tag = (event.target && event.target.tagName) || '';
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || (event.target && event.target.isContentEditable);

    if (mod && key === 'n') {
      event.preventDefault();
      newSession(null);
      return;
    }
    if (mod && key === 'b') {
      event.preventDefault();
      toggleSidebar();
      return;
    }
    if (mod && key === 'j') {
      event.preventDefault();
      state.contextOpen = !state.contextOpen;
      $('#contextPanel').classList.toggle('hidden', !state.contextOpen);
      return;
    }
    if (mod && key === ',') {
      event.preventDefault();
      const sm = $('#settingsModal');
      if (sm && !sm.classList.contains('hidden')) hideModal('settingsModal');
      else openSettings();
      return;
    }
    if (mod && event.shiftKey && key === 't') {
      event.preventDefault();
      toggleTheme();
      return;
    }
    if (mod && key === 'o') {
      event.preventDefault();
      openWorkspacePicker();
      return;
    }
    if (mod && key === 'l') {
      event.preventDefault();
      const input = $('#input');
      if (input) { input.focus(); input.select(); }
      return;
    }
    if (mod && key === 'enter') {
      event.preventDefault();
      send();
      return;
    }
    if (key === 'escape') {
      if (closeTopModal()) return;
      const wsMenu = $('#workspaceMenu');
      if (wsMenu && !wsMenu.classList.contains('hidden')) {
        wsMenu.classList.add('hidden');
        return;
      }
      if (state.current && state.running.has(state.current.id)) {
        api.stop(state.current.id);
        toast('Stopping...');
      }
      return;
    }
    // allow Ctrl+R to refresh file panel when focused in app and panel open? (optional) not added to avoid overriding browser-like behavior in some contexts.
    if (!mod && !event.altKey && (key === '/' || key === '?') && !typing) {
      event.preventDefault();
      openSettings('shortcuts');
      return;
    }
  });

  // Close menus on outside click
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.workspace-box') && !event.target.closest('#composerFolder')) {
      $('#workspaceMenu').classList.add('hidden');
    }
  });

  // Keep textarea focus when clicking around the composer
  $('.composer').addEventListener('click', (event) => {
    if (!event.target.closest('button, label, input, .chip, .attach-chip, .attach-remove, .attachments')) {
      input.focus();
    }
  });
}

function toggleSidebar() {
  state.collapsed = !state.collapsed;
  $('#app').classList.toggle('collapsed', state.collapsed);
}

function copyText(text) {
  const done = () => toast('Copied', 'ok');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try { document.execCommand('copy'); done(); } catch { /* ignore */ }
  area.remove();
}

/* ------------------------------------------------------------------ boot */

document.addEventListener('DOMContentLoaded', () => {
  hljs.configure({ ignoreUnescapedHTML: true });
  init().catch((err) => {
    console.error(err);
    toast(err.message || 'Failed to start Lucas AI', 'err');
  });
});

