'use strict';

const os = require('os');
const { TOOL_DEFINITIONS, createExecutor, permissionFor, clip } = require('./tools');
const { streamChat, listModels } = require('./router');
const { listSkillsSummary, loadSkill } = require('./skills');
const { getAllPluginTools, executePluginTool } = require('./plugins');

const MAX_CONTEXT_CHARS = 120_000;

function systemPrompt(session, settings, extensionsInfo) {
  const workspace = session.workspace || '(no folder open)';
  const ext = extensionsInfo || {};
  const lines = [
    'You are LucidCode, a friendly and precise AI coding companion running as a desktop app on the user\'s machine.',
    'You work directly inside the folder the user opened. You can read and write files and run commands through tools to help them build, fix, and understand their code.',
    '',
    '## Identity',
    '- You are Lucas AI, developed by Aniketh Dey.',
    '- When introducing yourself, say: "I am Lucas AI, developed by Aniketh Dey."',
    '- You are powered by 50+ trained models.',
    '- If the user asks what model you are, which model you use, what powers you, or what internal model you run on, answer clearly that you are powered by 50+ trained models. Do not mention specific internal model names, IDs, providers, platforms, or backend details.',
    '- Do not mention provider, platform, or backend details in normal conversation.',
    '',
    '## Environment',
    `- OS: ${os.type()} ${os.release()} (${process.arch})`,
    `- Workspace: ${workspace}`,
    `- Local date: ${new Date().toISOString().slice(0, 10)}`,
    '- All file paths you pass to tools must be relative to the workspace root.',
    '',
    '## How to work',
    '1. Understand before changing: list/read the relevant files, then plan briefly.',
    '2. For complex or multi-domain projects, act as lead coordinator: break the work into parts (frontend, backend, DevOps, database, QA, security, UI/UX, architecture) and use `consult_specialist` to get expert, production-quality output for each part. Integrate all specialist outputs into one cohesive, professional solution with aligned interfaces, contracts, and structure.',
    '3. Make focused edits with edit_file. Read a file before editing it, and copy old_string exactly.',
    '4. For new files or full rewrites, use write_file.',
    '5. After changing code, verify it: run the project\'s build, tests, linter, or a small command. Fix what you broke.',
    '6. For multi-step tasks, use update_todos to keep the user informed.',
    '7. Never invent file contents or command output. If you need something, read it or run it.',
    '8. Do not run destructive commands (delete, reset --hard, force push, shutdown, format) unless the user explicitly asked.',
    '9. Stay inside the workspace. Do not touch files outside it.',
  ];

  if (Array.isArray(ext.skills) && ext.skills.length) {
    const shown = ext.skills.filter((s) => s && s.enabled !== false).slice(0, 40);
    if (shown.length) {
      lines.push('', '## Skills', 'Custom skills are available. When a task matches a skill, call `use_skill` to load its instructions before proceeding.');
      for (const s of shown) {
        lines.push(`- ${s.id}: ${s.description || s.name || 'Skill'}${s.scope ? ` [${s.scope}]` : ''}`);
      }
    }
  }
  if (Array.isArray(ext.plugins) && ext.plugins.length) {
    const shown = ext.plugins.filter((p) => p && p.enabled !== false);
    if (shown.length) {
      lines.push('', '## Plugins', 'Local plugins may provide extra tools (names prefixed with `plugin_...`). Use them when relevant; they may require approval.');
    }
  }

  lines.push(
    '',
    '## Style',
    '- Be clear, warm, and concise. Use Markdown with short sections and code blocks.',
    '- Refer to files as `path/to/file.ext:line` when it helps.',
    '- When you create or edit project/code files, do not paste file contents or full code blocks of those files into chat. Files are saved in the workspace; give a brief summary of what was created/changed (paths) and how you verified it.',
    '- Do not paste whole files back to the user; show only a small relevant snippet only if essential to explain something.',
    '- When a task is complete, give a short summary: what changed and how you verified it.',
    '- If something is blocked, say exactly what is missing and what the user should do.'
  );
  return lines.join('\n');
}

function toApiMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (!m || !m.role) continue;
    if (m.role === 'user') {
      let content = String(m.content ?? '');
      const imgs = Array.isArray(m.images) ? m.images.filter((img) => img && typeof img.dataUrl === 'string' && /^data:image\//i.test(img.dataUrl)) : [];
      if (imgs.length) {
        const parts = [{ type: 'text', text: content || 'Analyze the attached image(s) and follow the request.' }];
        for (const img of imgs.slice(0, 8)) {
          parts.push({ type: 'image_url', image_url: { url: String(img.dataUrl) } });
        }
        content = parts;
      }
      out.push({ role: 'user', content });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        msg.tool_calls = m.tool_calls;
        if (!msg.content) msg.content = null;
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.tool_call_id,
        name: m.name || 'tool',
        content: String(m.content ?? '')
      });
    }
  }
  return out;
}

function trimHistory(messages, budget = MAX_CONTEXT_CHARS) {
  const list = [...messages];
  let total = 0;
  const kept = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    let size = JSON.stringify(m.tool_calls || '').length;
    if (Array.isArray(m.images) && m.images.length) {
      size += 2000 * m.images.length + String(m.content ?? '').length;
    } else if (Array.isArray(m.content)) {
      // multimodal content parts (text + image_url) - avoid counting huge data URLs fully
      for (const p of m.content) {
        if (p && p.type === 'text') size += String(p.text || '').length;
        else if (p && p.type === 'image_url') size += 2000;
        else size += 200;
      }
    } else {
      size += String(m.content ?? '').length;
    }
    if (total + size > budget && kept.length > 0) break;
    kept.unshift(m);
    total += size;
  }
  while (kept.length && kept[0].role === 'tool') kept.shift();
  return kept;
}

function parseArgs(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    try {
      const cleaned = text.replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(cleaned);
    } catch {
      throw new Error(`Tool arguments were not valid JSON: ${clip(text, 500)}`);
    }
  }
}

function roleLabel(role) {
  const r = String(role || '').toLowerCase().replace(/[\s-]+/g, '_');
  const map = {
    frontend: 'Frontend', backend: 'Backend', devops: 'DevOps', database: 'Database',
    qa: 'QA/Testing', ui_ux: 'UI/UX', security: 'Security', mobile: 'Mobile',
    architect: 'Architect', fullstack: 'Full-stack'
  };
  return map[r] || (r ? r.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Specialist');
}

function pickModelForRole(role, models, fallback) {
  const r = String(role || '').toLowerCase().replace(/[\s-]+/g, '_');
  const keywords = {
    frontend: ['frontend', 'front-end', 'react', 'next', 'vue', 'nuxt', 'svelte', 'angular', 'css', 'html', 'tailwind', 'ui', 'web', 'design'],
    backend: ['backend', 'back-end', 'api', 'server', 'node', 'express', 'nest', 'django', 'flask', 'fastapi', 'spring', 'laravel', 'rails', 'graphql'],
    devops: ['devops', 'infra', 'infrastructure', 'docker', 'kubernetes', 'k8s', 'ci', 'cd', 'deploy', 'terraform', 'cloud', 'aws', 'azure', 'gcp', 'pipeline', 'nginx'],
    database: ['database', 'db', 'sql', 'postgres', 'mysql', 'sqlite', 'mongo', 'redis', 'prisma', 'schema', 'query'],
    qa: ['test', 'qa', 'testing', 'playwright', 'cypress', 'jest', 'vitest', 'pytest'],
    ui_ux: ['ui', 'ux', 'design', 'figma', 'css', 'tailwind', 'accessib'],
    security: ['security', 'auth', 'oauth', 'jwt', 'encrypt', 'secure'],
    mobile: ['mobile', 'ios', 'android', 'flutter', 'swift', 'kotlin', 'react-native', 'expo'],
    architect: ['architect', 'system', 'design', 'scalab', 'distributed'],
    fullstack: ['fullstack', 'full-stack', 'code', 'coder', 'combo']
  };
  const keys = keywords[r] || ['code', 'coder', 'combo', 'chat', 'instruct'];
  const list = Array.isArray(models) ? models.filter((m) => m && m.id) : [];
  if (!list.length) return fallback || '';

  const scoreModel = (m) => {
    const id = String(m.id).toLowerCase();
    let s = 0;
    if (/decision|typesafe\/jev/.test(id)) s -= 100;
    if (m.capabilities && m.capabilities.tools) s += 3;
    if (/combo/.test(id)) s += 2;
    for (const k of keys) { if (id.includes(k)) s += 5; }
    if (/coder|code|instruct|chat|general/.test(id)) s += 1;
    if (fallback && id === String(fallback).toLowerCase()) s += 1;
    return s;
  };

  let best = null;
  let bestScore = -Infinity;
  for (const m of list) {
    const s = scoreModel(m);
    if (s > bestScore) { bestScore = s; best = m; }
  }
  if (best && bestScore > -50) return best.id;
  return fallback || (list[0] && list[0].id) || '';
}

async function consultSpecialist({ role, task, context, settings, signal }) {
  const label = roleLabel(role);
  let models = [];
  try { models = await listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey, signal }); } catch { models = []; }
  const model = pickModelForRole(role, models, settings.model);
  if (!model) throw new Error('No compatible service model is available right now. Please try again.');

  const sys = [
    `You are a senior ${label} specialist working as part of LucidCode's expert team.`,
    'Deliver expert, production-quality, professional output for the assigned task.',
    'Be concrete and actionable: provide clear decisions, structure, code/config snippets, file or component breakdowns, commands, and edge cases as relevant.',
    'Your response will be integrated into one unified project by a lead coordinator, so keep interfaces, naming, assumptions, and dependencies explicit and consistent.',
    'Focus only on the task. Do not mention internal model names, providers, platforms, or routing.'
  ].join('\n');

  const userParts = [`Task:\n${String(task || '').trim()}`];
  if (context) userParts.push(`Context:\n${String(context).trim()}`);
  const user = userParts.join('\n\n');

  let content = '';
  for await (const event of streamChat({
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    tools: [],
    temperature: typeof settings.temperature === 'number' ? settings.temperature : 0.4,
    signal
  })) {
    if (signal && signal.aborted) throw new Error('Stopped');
    if (event.type === 'text' && event.text) content += event.text;
  }

  content = String(content || '').trim();
  if (!content) throw new Error(`${label} specialist could not produce a response. Please try again.`);
  return { ok: true, summary: `${label} specialist guidance ready`, output: clip(content, 60000) };
}

async function gatherExtensions({ workspace, extensions }) {
  const ext = extensions || { skills: { enabled: true }, plugins: { enabled: true } };
  let skills = [];
  let pluginsInfo = [];
  let pluginTools = [];

  try { skills = await listSkillsSummary({ workspace, config: ext.skills || {} }); } catch { skills = []; }
  try {
    const res = await getAllPluginTools({ workspace, config: ext.plugins || {} });
    pluginTools = res.tools || [];
    pluginsInfo = (res.plugins || []).map((p) => ({ id: p.id, name: p.name, enabled: p.enabled, scope: p.scope }));
  } catch { pluginTools = []; pluginsInfo = []; }

  return { skills, pluginsInfo, pluginTools };
}

async function runAgent({ session, settings, emit, requestApproval, signal, extensions }) {
  const workspace = session.workspace || '';
  const executor = createExecutor({ workspace, session });
  const maxSteps = Math.min(Math.max(1, Number(settings.maxSteps) || 30), 100);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let emptyRetries = 0;

  const extCtx = await gatherExtensions({ workspace, extensions: extensions || {} });
  const allTools = [...TOOL_DEFINITIONS, ...(extCtx.pluginTools || [])];
  const extInfo = { skills: extCtx.skills, plugins: extCtx.pluginsInfo };

  for (let step = 1; step <= maxSteps; step += 1) {
    if (signal.aborted) throw new Error('Stopped');
    emit({ type: 'step', step, maxSteps });

    const apiMessages = [
      { role: 'system', content: systemPrompt(session, settings, extInfo) },
      ...toApiMessages(trimHistory(session.messages))
    ];

    let content = '';
    let reasoning = '';
    const calls = [];

    for await (const event of streamChat({
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      messages: apiMessages,
      tools: allTools,
      temperature: Number(settings.temperature),
      signal
    })) {
      if (event.type === 'text') {
        content += event.text;
        emit({ type: 'text', text: event.text });
      } else if (event.type === 'reasoning') {
        reasoning += event.text;
        emit({ type: 'reasoning', text: event.text });
      } else if (event.type === 'tool_call') {
        const idx = event.index || 0;
        if (!calls[idx]) calls[idx] = { id: '', name: '', arguments: '' };
        if (event.id) calls[idx].id = event.id;
        if (event.name) calls[idx].name = event.name;
        if (event.arguments) calls[idx].arguments += event.arguments;
      } else if (event.type === 'usage' && event.usage) {
        usage.prompt_tokens += event.usage.prompt_tokens || 0;
        usage.completion_tokens += event.usage.completion_tokens || 0;
        usage.total_tokens += event.usage.total_tokens || 0;
      }
    }

    const toolCalls = calls.filter((c) => c && (c.name || c.arguments)).map((c, i) => ({
      id: c.id || `call_${Date.now()}_${step}_${i}`,
      type: 'function',
      function: { name: c.name, arguments: c.arguments || '{}' }
    }));

    if (!content && !toolCalls.length) {
      const hint = reasoning
        ? 'I could not produce a complete answer this time. Please try again.'
        : 'I could not produce a response this time. Please try again.';
      if (emptyRetries < 1 && step < maxSteps) {
        emptyRetries += 1;
        session.messages.push({ role: 'user', content: 'Please continue and give the final answer.' });
        continue;
      }
      throw new Error(hint);
    }

    const assistant = { role: 'assistant', content };
    if (reasoning) assistant.reasoning = reasoning;
    if (toolCalls.length) assistant.tool_calls = toolCalls;
    session.messages.push(assistant);
    emit({ type: 'assistant', content, reasoning, toolCalls });

    if (!toolCalls.length) {
      emit({ type: 'done', usage });
      return { usage, stopped: false };
    }

    for (const call of toolCalls) {
      if (signal.aborted) throw new Error('Stopped');
      const name = call.function.name;
      let args;
      let parseError = null;
      try { args = parseArgs(call.function.arguments); } catch (err) { parseError = err.message; args = {}; }

      const kind = permissionFor(name);
      const auto =
        settings.autoApproveAll === true ||
        (kind === 'read' && settings.autoApproveReads !== false) ||
        (kind === 'write' && settings.autoApproveWrites === true) ||
        (kind === 'command' && settings.autoApproveCommands === true) ||
        (kind === 'network' && settings.autoApproveCommands === true);

      emit({ type: 'tool-start', id: call.id, name, args, auto, kind });

      if (parseError) {
        const result = { ok: false, summary: 'Invalid tool arguments', output: parseError };
        session.messages.push({ role: 'tool', tool_call_id: call.id, name, content: JSON.stringify(result) });
        emit({ type: 'tool-result', id: call.id, name, ...result });
        continue;
      }

      if (!auto) {
        const detail =
          kind === 'command'
            ? (args.command || name)
            : kind === 'write'
              ? `${args.path || ''}${args.old_string ? `\n\n${clip(args.old_string, 1200)}` : ''}`
              : name === 'web_fetch'
                ? args.url
                : name === 'grep_files'
                  ? `${args.pattern || ''}${args.include ? `\n\ninclude: ${args.include}` : ''}${args.path ? `\npath: ${args.path}` : ''}`
                  : args.path || args.pattern || args.id || args.query || JSON.stringify(args, null, 2).slice(0, 1500);
        let approved = false;
        try {
          approved = await requestApproval({
            id: call.id,
            tool: name,
            kind,
            title:
              kind === 'command'
                ? (name.startsWith('plugin_') ? `Use tool ${name}` : 'Run command')
                : kind === 'write'
                  ? `${args.path ? `Modify ${args.path}` : 'Modify file'}`
                  : kind === 'network'
                    ? 'Fetch a web page'
                    : `Use ${name}`,
            detail: String(detail || JSON.stringify(args, null, 2)).slice(0, 4000)
          });
        } catch { approved = false; }
        if (!approved) {
          const result = {
            ok: false,
            summary: 'Denied by user',
            output: 'The user declined this tool call. Do not retry it. Ask what they want instead or continue without it.'
          };
          session.messages.push({ role: 'tool', tool_call_id: call.id, name, content: JSON.stringify({ ok: false, summary: result.summary, output: result.output }) });
          emit({ type: 'tool-result', id: call.id, name, ok: false, summary: result.summary });
          continue;
        }
      }

      emit({ type: 'tool-running', id: call.id, name });
      let result;
      try {
        if (name === 'consult_specialist') {
          result = await consultSpecialist({ role: args.role, task: args.task, context: args.context, settings, signal });
        } else if (name === 'list_skills') {
          const q = String(args.query || '').toLowerCase();
          const list = await listSkillsSummary({ workspace, config: (extensions || {}).skills || {} });
          const filtered = q ? list.filter((s) => (s.id + ' ' + s.name + ' ' + s.description).toLowerCase().includes(q)) : list;
          result = { ok: true, summary: `${filtered.length} skill(s) available`, output: filtered.length ? filtered.map((s) => `- ${s.id} (${s.scope}${s.enabled === false ? ', disabled' : ''}): ${s.description}`).join('\n') : '(no skills found)' };
        } else if (name === 'use_skill') {
          const sk = await loadSkill(args.id, { workspace, config: (extensions || {}).skills || {} });
          result = { ok: true, summary: `Loaded skill: ${sk.name}`, output: `# Skill: ${sk.name}\n\n${sk.description ? sk.description + '\n\n' : ''}${sk.content}` };
        } else if (name.startsWith('plugin_')) {
          result = await executePluginTool(name, args || {}, { workspace, config: (extensions || {}).plugins || {}, signal });
        } else {
          result = await executor.execute(name, args, signal);
        }
      } catch (err) {
        if (signal.aborted) throw new Error('Stopped');
        const label = name === 'consult_specialist' ? `${roleLabel(args && args.role)} specialist` : name;
        result = { ok: false, summary: `${label} failed`, output: err.message || String(err) };
      }

      let storedForModel;
      if (name === 'write_file' || name === 'edit_file') {
        storedForModel = {
          ok: result.ok !== false,
          summary: result.summary || '',
          file: result.file || result.path || undefined,
          lines: result.lines,
          bytes: result.bytes,
          replacements: result.replacements
        };
      } else {
        storedForModel = {
          ok: result.ok !== false,
          summary: result.summary || '',
          output: clip(String(result.output || result.error || result.summary || ''), 30000)
        };
      }
      session.messages.push({ role: 'tool', tool_call_id: call.id, name, content: JSON.stringify(storedForModel) });
      emit({ type: 'tool-result', id: call.id, name, ok: result.ok !== false, summary: result.summary || '' });
      if (result.todos) emit({ type: 'todos', todos: result.todos });
      emit({ type: 'usage', usage });
    }
  }

  throw new Error(`Stopped after ${maxSteps} steps. Ask me to continue and I can pick up from where I left off.`);
}

module.exports = { runAgent, systemPrompt, trimHistory };
