'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.output', 'dist', 'build', 'out',
  'coverage', '__pycache__', '.venv', 'venv', 'env', '.cache', '.turbo', '.parcel-cache',
  'target', 'obj', '.gradle', '.idea', '.vs', 'vendor', 'Pods', '.expo', '.angular'
]);

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.gz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.node', '.bin', '.wasm', '.gguf', '.mp3', '.mp4', '.wav', '.mov',
  '.ttf', '.woff', '.woff2', '.eot', '.sqlite', '.db', '.class', '.jar', '.pyc', '.o', '.a', '.lib'
]);

const MAX_READ_BYTES = 400_000;
const MAX_OUTPUT = 30_000;

function clip(text, max = MAX_OUTPUT) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n\n[... truncated ${s.length - max} characters ...]`;
}

function isProbablyBinary(buf) {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i += 1) if (buf[i] === 0) return true;
  return false;
}

function resolveInside(workspace, input) {
  if (!workspace) throw new Error('No workspace folder is open. Open a folder first.');
  const base = path.resolve(workspace);
  const rel = String(input || '.').trim();
  const abs = path.resolve(base, rel);
  const relative = path.relative(base, abs);
  if (relative && (relative.startsWith('..') || path.isAbsolute(relative))) {
    throw new Error(`Path "${input}" is outside the workspace. Tools may only touch files inside the open folder.`);
  }

  // Best-effort symlink containment: ensure the nearest existing path resolves inside workspace.
  try {
    const baseReal = fs.realpathSync(base);
    let probe = abs;
    let suffix = '';
    while (true) {
      try {
        const probeReal = fs.realpathSync(probe);
        const relReal = path.relative(baseReal, probeReal);
        if (relReal && (relReal.startsWith('..') || path.isAbsolute(relReal))) {
          throw new Error(`Path "${input}" resolves outside the workspace.`);
        }
        if (suffix) {
          const finalAbs = path.resolve(probeReal, suffix);
          const relFinal = path.relative(baseReal, finalAbs);
          if (relFinal && (relFinal.startsWith('..') || path.isAbsolute(relFinal))) {
            throw new Error(`Path "${input}" resolves outside the workspace.`);
          }
        }
        break;
      } catch (err) {
        if (err && /resolves outside the workspace/.test(String(err.message || ''))) throw err;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        const name = path.basename(probe);
        suffix = suffix ? path.join(name, suffix) : name;
        probe = parent;
      }
    }
  } catch (err) {
    if (err && /resolves outside the workspace/.test(String(err.message || ''))) throw err;
    // If realpath checks fail unexpectedly, fall back to lexical containment already enforced.
  }

  return abs;
}

function displayPath(workspace, abs) {
  const rel = path.relative(workspace, abs);
  return rel ? rel.split(path.sep).join('/') : '.';
}

function shouldSkipDir(name) {
  return IGNORED_DIRS.has(name) || name.startsWith('.git');
}

async function walk(root, { maxDepth = 8, limit = 4000, onFile, signal } = {}) {
  const queue = [{ dir: root, depth: 0 }];
  let seen = 0;
  while (queue.length) {
    if (signal?.aborted) throw new Error('Aborted');
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name) || depth + 1 > maxDepth) continue;
        queue.push({ dir: abs, depth: depth + 1 });
      } else if (entry.isFile()) {
        seen += 1;
        if (seen > limit) return;
        if (onFile) await onFile(abs, entry);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* diff                                                                */
/* ------------------------------------------------------------------ */

function lineDiff(oldText, newText, context = 2) {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  if (a.length * b.length > 4_000_000) {
    return [{ type: 'meta', text: `File changed (${a.length} -> ${b.length} lines, diff too large to display).` }];
  }
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'ctx', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', text: a[i], oldLine: i + 1 });
      i += 1;
    } else {
      rows.push({ type: 'add', text: b[j], newLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    rows.push({ type: 'del', text: a[i], oldLine: i + 1 });
    i += 1;
  }
  while (j < m) {
    rows.push({ type: 'add', text: b[j], newLine: j + 1 });
    j += 1;
  }

  // Collapse long runs of unchanged lines into context windows.
  const keep = new Uint8Array(rows.length);
  rows.forEach((row, idx) => {
    if (row.type === 'ctx') return;
    const from = Math.max(0, idx - context);
    const to = Math.min(rows.length - 1, idx + context);
    for (let k = from; k <= to; k += 1) keep[k] = 1;
  });
  const out = [];
  let skipped = false;
  rows.forEach((row, idx) => {
    if (keep[idx]) {
      out.push(row);
      skipped = false;
    } else if (!skipped) {
      out.push({ type: 'meta', text: '...' });
      skipped = true;
    }
  });
  if (out.length > 600) {
    return out.slice(0, 600).concat([{ type: 'meta', text: `... diff truncated (${out.length - 600} more lines)` }]);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* tool definitions                                                    */
/* ------------------------------------------------------------------ */

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a text file from the workspace. Returns numbered lines. Always read a file before editing it.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          offset: { type: 'number', description: '1-based first line to read (optional).' },
          limit: { type: 'number', description: 'Maximum lines to read (default 2000).' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Create a new file or replace an entire file. Prefer edit_file for small changes to existing files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          content: { type: 'string', description: 'Full file content to write.' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace an exact string in a file. old_string must match exactly, including whitespace and indentation, and must be unique unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          old_string: { type: 'string', description: 'Exact text to find.' },
          new_string: { type: 'string', description: 'Replacement text (empty string deletes).' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' }
        },
        required: ['path', 'old_string', 'new_string']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders in the workspace as an indented tree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder to list, relative to the workspace (default ".").' },
          depth: { type: 'number', description: 'How many levels deep to list (default 2, max 5).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'glob_files',
      description: 'Find files by glob pattern, for example "**/*.ts" or "src/**/*.css".',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern.' },
          path: { type: 'string', description: 'Folder to search from (default workspace root).' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep_files',
      description:
        'Search file contents with a JavaScript regular expression. Returns path:line: text matches.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for.' },
          path: { type: 'string', description: 'Folder or file to search (default workspace root).' },
          include: { type: 'string', description: 'Only search files matching this glob (e.g. "*.js").' },
          max_results: { type: 'number', description: 'Maximum matches (default 80, max 400).' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Run a shell command in the workspace folder. Use it to build, test, install dependencies, or inspect the project. Avoid destructive commands unless explicitly requested.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run in the workspace.' },
          timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 120000, max 600000).' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a URL and return readable text. Use for documentation and error lookups.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'http(s) URL to fetch.' } },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_todos',
      description:
        'Maintain a short task list for multi-step work. Send the full list every time. Mark exactly one item in_progress while working on it.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            description: 'The complete todo list.',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
              },
              required: ['content', 'status']
            }
          }
        },
        required: ['todos']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_skills',
      description: 'List available custom skills (workspace and global). Use to discover skills relevant to the task.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional text to filter skills by id, name, or description.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'use_skill',
      description: 'Load the full instructions for a custom skill by id or name. Use this when a task matches an available skill.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Skill id or name to load.' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'consult_specialist',
      description:
        'Consult a domain specialist to get expert, production-quality guidance or implementation details for a subtask. Use this to distribute complex work across roles (frontend, backend, devops, database, qa, ui_ux, security, mobile, architect) while you coordinate and integrate everything into one cohesive professional result.',
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: 'Specialist role: frontend, backend, devops, database, qa, ui_ux, security, mobile, or architect.'
          },
          task: {
            type: 'string',
            description: 'Detailed task or question for the specialist, including goals, constraints, and expected deliverables.'
          },
          context: {
            type: 'string',
            description: 'Relevant project context, requirements, or snippets the specialist should consider (optional).'
          }
        },
        required: ['role', 'task']
      }
    }
  }
];

/* ------------------------------------------------------------------ */
/* glob helper                                                         */
/* ------------------------------------------------------------------ */

function globToRegex(glob) {
  let g = String(glob).replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 1;
        if (g[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end > i) {
        const parts = g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        out += '(?:' + parts.join('|') + ')';
        i = end;
      } else out += '\\{';
    } else if ('.+^$()|[]\\'.includes(c)) out += '\\' + c;
    else out += c;
  }
  out += '$';
  try {
    return new RegExp(out, 'i');
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* executors                                                           */
/* ------------------------------------------------------------------ */

function createExecutor({ workspace, session }) {
  async function execReadFile(args) {
    const abs = resolveInside(workspace, args.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) throw new Error(`File not found: ${args.path}`);
    if (stat.isDirectory()) throw new Error(`${args.path} is a folder. Use list_files instead.`);
    if (stat.size > MAX_READ_BYTES * 3) throw new Error(`File is too large (${Math.round(stat.size / 1024)} KB). Read a section with offset/limit.`);
    const buf = await fsp.readFile(abs);
    if (isProbablyBinary(buf)) throw new Error(`${args.path} looks like a binary file.`);
    const text = buf.toString('utf8').slice(0, MAX_READ_BYTES);
    const offset = Math.max(1, Number(args.offset) || 1);
    const limit = Math.min(Math.max(1, Number(args.limit) || 2000), 8000);
    const lines = text.split(/\r?\n/);
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const width = String(offset + slice.length - 1).length;
    const numbered = slice.map((line, idx) => `${String(offset + idx).padStart(width, ' ')} | ${line}`).join('\n');
    const note = lines.length > offset - 1 + limit ? `\n\n[showing lines ${offset}-${offset + slice.length - 1} of ${lines.length}]` : '';
    return {
      ok: true,
      summary: `Read ${displayPath(workspace, abs)} (${slice.length} lines)`,
      output: numbered + note
    };
  }

  async function execWriteFile(args) {
    const abs = resolveInside(workspace, args.path);
    const oldText = await fsp.readFile(abs, 'utf8').catch(() => '');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const next = String(args.content ?? '');
    await fsp.writeFile(abs, next, 'utf8');
    const rel = displayPath(workspace, abs);
    const created = !oldText;
    const lines = next.length ? next.split(/\r?\n/).length : 0;
    return {
      ok: true,
      summary: created ? `Created ${rel}` : `Updated ${rel}`,
      file: rel,
      lines,
      bytes: Buffer.byteLength(next, 'utf8')
    };
  }

  async function execEditFile(args) {
    const abs = resolveInside(workspace, args.path);
    const oldText = await fsp.readFile(abs, 'utf8').catch(() => null);
    if (oldText === null) throw new Error(`File not found: ${args.path}`);
    const find = String(args.old_string ?? '');
    const replace = String(args.new_string ?? '');
    if (!find) throw new Error('old_string must not be empty.');
    const count = oldText.split(find).length - 1;
    if (count === 0) {
      throw new Error(
        'old_string was not found. Read the file again and copy the exact text, including indentation.'
      );
    }
    if (count > 1 && !args.replace_all) {
      throw new Error(`old_string appears ${count} times. Add more surrounding context or set replace_all to true.`);
    }
    const next = args.replace_all ? oldText.split(find).join(replace) : oldText.replace(find, replace);
    await fsp.writeFile(abs, next, 'utf8');
    const rel = displayPath(workspace, abs);
    return {
      ok: true,
      summary: `Edited ${rel} (${count} replacement${count === 1 ? '' : 's'})`,
      file: rel,
      replacements: count
    };
  }

  async function execListFiles(args) {
    const root = resolveInside(workspace, args.path || '.');
    const depth = Math.min(Math.max(1, Number(args.depth) || 2), 5);
    const lines = [];
    let folders = 0;
    let files = 0;

    async function rec(dir, level, prefix) {
      if (level > depth) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const visible = entries.filter((e) => !(e.isSymbolicLink && e.isSymbolicLink()) && !shouldSkipDir(e.name));
      for (let idx = 0; idx < visible.length; idx += 1) {
        const entry = visible[idx];
        const last = idx === visible.length - 1;
        const abs = path.join(dir, entry.name);
        lines.push(`${prefix}${last ? '└─ ' : '├─ '}${entry.name}${entry.isDirectory() ? '/' : ''}`);
        if (entry.isDirectory()) {
          folders += 1;
          await rec(abs, level + 1, prefix + (last ? '   ' : '│  '));
        } else {
          files += 1;
        }
        if (lines.length > 900) return;
      }
    }

    await rec(root, 1, '');
    if (!lines.length) return { ok: true, summary: 'Empty folder', output: '(empty folder)' };
    return {
      ok: true,
      summary: `Listed ${displayPath(workspace, root)} (${files} files, ${folders} folders)`,
      output: lines.join('\n') + (lines.length > 900 ? '\n[... truncated]' : '')
    };
  }

  async function execGlobFiles(args) {
    const root = resolveInside(workspace, args.path || '.');
    const regex = globToRegex(args.pattern || '**/*');
    if (!regex) throw new Error('Invalid glob pattern.');
    const found = [];
    const testPath = (abs) => {
      const rel = displayPath(workspace, abs);
      return regex.test(rel) || regex.test(path.basename(abs));
    };
    const stat = await fsp.stat(root).catch(() => null);
    if (!stat) throw new Error(`Folder not found: ${args.path}`);
    if (stat.isFile()) {
      if (testPath(root)) found.push(displayPath(workspace, root));
    } else {
      await walk(root, {
        maxDepth: 12,
        limit: 6000,
        onFile: (abs) => {
          if (testPath(abs) && found.length < 300) found.push(displayPath(workspace, abs));
        }
      });
    }
    return {
      ok: true,
      summary: found.length ? `Found ${found.length} file(s) for ${args.pattern}` : `No files matched ${args.pattern}`,
      output: found.length ? found.join('\n') : '(no matches)'
    };
  }

  async function execGrepFiles(args) {
    const root = resolveInside(workspace, args.path || '.');
    let regex;
    try {
      regex = new RegExp(args.pattern, 'i');
    } catch (err) {
      throw new Error(`Invalid regular expression: ${err.message}`);
    }
    const include = args.include ? globToRegex(args.include) : null;
    const max = Math.min(Math.max(1, Number(args.max_results) || 80), 400);
    const results = [];
    const stat = await fsp.stat(root).catch(() => null);
    if (!stat) throw new Error(`Path not found: ${args.path}`);

    async function scanFile(abs) {
      if (results.length >= max) return;
      if (BINARY_EXT.has(path.extname(abs).toLowerCase())) return;
      if (include && !include.test(path.basename(abs)) && !include.test(displayPath(workspace, abs))) return;
      const st = await fsp.stat(abs).catch(() => null);
      if (!st || st.size > 1_500_000) return;
      const buf = await fsp.readFile(abs).catch(() => null);
      if (!buf || isProbablyBinary(buf)) return;
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && results.length < max; i += 1) {
        const line = lines[i];
        if (line.length > 700) continue;
        regex.lastIndex = 0;
        if (regex.test(line)) {
          results.push(`${displayPath(workspace, abs)}:${i + 1}: ${line.trim().slice(0, 220)}`);
        }
      }
    }

    if (stat.isFile()) await scanFile(root);
    else {
      await walk(root, { maxDepth: 12, limit: 8000, onFile: scanFile });
    }
    return {
      ok: true,
      summary: results.length ? `${results.length} match(es) for /${args.pattern}/` : `No matches for /${args.pattern}/`,
      output: results.length ? results.join('\n') : '(no matches)'
    };
  }

  async function execRunCommand(args, signal) {
    if (!workspace) throw new Error('No workspace folder is open.');
    const command = String(args.command || '').trim();
    if (!command) throw new Error('command is empty.');
    const timeout = Math.min(Math.max(2000, Number(args.timeout_ms) || 120000), 600000);

    return await new Promise((resolve) => {
      const started = Date.now();
      const isWin = process.platform === 'win32';
      const shellCmd = isWin
        ? { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], opts: { windowsHide: true } }
        : { file: process.env.SHELL || '/bin/bash', args: ['-lc', command], opts: { detached: true } };
      const child = spawn(shellCmd.file, shellCmd.args, {
        cwd: workspace,
        env: { ...process.env, CI: '1', NO_COLOR: '1' },
        ...(shellCmd.opts || {})
      });
      let stdout = '';
      let stderr = '';
      let killed = false;
      const killChild = () => {
        try {
          if (isWin) {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            // best-effort: kill process group when detached, else the child
            try {
              if (child.pid) process.kill(-child.pid, 'SIGTERM');
            } catch {
              try { child.kill('SIGTERM'); } catch { /* ignore */ }
            }
            setTimeout(() => {
              try {
                if (child.pid) process.kill(-child.pid, 'SIGKILL');
              } catch {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
              }
            }, 400).unref && setTimeout(() => {}, 0);
          }
        } catch {
          try { child.kill(isWin ? undefined : 'SIGKILL'); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        killed = true;
        killChild();
      }, timeout);
      const onAbort = () => {
        killed = true;
        killChild();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      child.stdout && child.stdout.on('data', (d) => {
        if (stdout.length < 200_000) stdout += d.toString();
      });
      child.stderr && child.stderr.on('data', (d) => {
        if (stderr.length < 200_000) stderr += d.toString();
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ ok: false, summary: 'Command failed to start', output: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        const ms = Date.now() - started;
        const parts = [];
        if (stdout.trim()) parts.push(stdout.trimEnd());
        if (stderr.trim()) parts.push((stdout.trim() ? '\n[stderr]\n' : '') + stderr.trimEnd());
        if (!parts.length) parts.push('(no output)');
        const suffix = killed ? `\n\n[process terminated after ${ms} ms]` : '';
        resolve({
          ok: code === 0 && !killed,
          summary: killed ? `Command stopped after ${(ms / 1000).toFixed(1)}s` : `Command exited with code ${code} in ${(ms / 1000).toFixed(1)}s`,
          output: clip(parts.join('\n') + suffix)
        });
      });
    });
  }

  function isBlockedHostname(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || /^fe[89ab]/i.test(host)) return true; // IPv6 ULA/link-local
    const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      const a = +m[1], b = +m[2];
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  }

  async function execWebFetch(args) {
    let url;
    try {
      url = new URL(args.url);
    } catch {
      throw new Error('Invalid URL.');
    }
    if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) URLs are supported.');
    if (isBlockedHostname(url.hostname)) {
      throw new Error('This URL cannot be accessed.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: 'error',
        headers: { 'User-Agent': 'LucasAI/1.0 (+desktop coding companion)' }
      });
      const type = res.headers.get('content-type') || '';
      let text = await res.text();
      if (type.includes('html')) {
        text = text
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
          .replace(/<\/(p|div|h[1-6]|li|tr|pre|section|article)>/gi, '\n')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .replace(/[ \t]{2,}/g, ' ');
      }
      return {
        ok: res.ok,
        summary: `Fetched ${url.hostname} (${res.status})`,
        output: `HTTP ${res.status}\n\n` + clip(text, 25000)
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function execUpdateTodos(args) {
    const todos = (Array.isArray(args.todos) ? args.todos : []).slice(0, 30).map((t) => ({
      content: String(t.content || '').slice(0, 300),
      status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending'
    }));
    if (session) session.todos = todos;
    const done = todos.filter((t) => t.status === 'completed').length;
    return {
      ok: true,
      summary: `Todo list updated (${done}/${todos.length} done)`,
      output: todos.map((t) => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '>' : ' '}] ${t.content}`).join('\n') || '(empty)',
      todos
    };
  }

  async function execute(name, args, signal) {
    switch (name) {
      case 'read_file':
        return execReadFile(args || {});
      case 'write_file':
        return execWriteFile(args || {});
      case 'edit_file':
        return execEditFile(args || {});
      case 'list_files':
        return execListFiles(args || {});
      case 'glob_files':
        return execGlobFiles(args || {});
      case 'grep_files':
        return execGrepFiles(args || {});
      case 'run_command':
        return execRunCommand(args || {}, signal);
      case 'web_fetch':
        return execWebFetch(args || {});
      case 'update_todos':
        return execUpdateTodos(args || {});
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return { execute };
}

function permissionFor(name) {
  if (['write_file', 'edit_file'].includes(name)) return 'write';
  if (name === 'run_command') return 'command';
  if (name === 'web_fetch') return 'network';
  if (typeof name === 'string' && name.startsWith('plugin_')) return 'command';
  return 'read';
}

module.exports = {
  TOOL_DEFINITIONS,
  createExecutor,
  permissionFor,
  resolveInside,
  displayPath,
  lineDiff,
  clip
};


