'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

function homeDir() {
  try { return os.homedir(); } catch { return ''; }
}

function isPlainObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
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

function skillDirs(extra = [], workspace = '') {
  const home = homeDir();
  const dirs = [];
  const push = (p) => { if (p) dirs.push(path.resolve(p)); };
  // global / cross-platform-ish common locations
  if (home) {
    push(path.join(home, '.lucidcode', 'skills'));
    push(path.join(home, '.claude', 'skills'));
    push(path.join(home, '.cursor', 'skills'));
    push(path.join(home, '.codex', 'skills'));
    push(path.join(home, '.config', 'lucidcode', 'skills'));
    push(path.join(home, '.config', 'opencode', 'skills'));
  }
  if (process.env.APPDATA) {
    push(path.join(process.env.APPDATA, 'lucidcode', 'skills'));
    push(path.join(process.env.APPDATA, 'Claude', 'skills'));
  }
  // workspace-local
  if (workspace) {
    push(path.join(workspace, '.lucidcode', 'skills'));
    push(path.join(workspace, '.claude', 'skills'));
    push(path.join(workspace, '.cursor', 'skills'));
    push(path.join(workspace, '.opencode', 'skills'));
    push(path.join(workspace, '.github', 'skills'));
    push(path.join(workspace, 'skills'));
  }
  for (const p of extra || []) push(p);
  return uniq(dirs);
}

function parseFrontmatter(text) {
  const src = String(text || '');
  const m = src.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  const meta = {};
  let body = src;
  if (m) {
    body = src.slice(m[0].length);
    for (const line of m[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim().toLowerCase();
      let v = line.slice(idx + 1).trim();
      v = v.replace(/^['"]|['"]$/g, '');
      if (k) meta[k] = v;
    }
  }
  return { meta, body: body.trim() };
}

async function readSkillFile(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return parseFrontmatter(raw);
  } catch {
    return null;
  }
}

async function discoverSkills({ workspace = '', config = {} } = {}) {
  const cfg = isPlainObject(config) ? config : {};
  if (cfg.enabled === false) return [];
  const extra = Array.isArray(cfg.extraPaths) ? cfg.extraPaths : [];
  const disabled = new Set((Array.isArray(cfg.disabled) ? cfg.disabled : []).map((s) => String(s)));
  const dirs = skillDirs(extra, workspace);
  const out = [];
  const seen = new Set();

  for (const dir of dirs) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      try {
        let file = '';
        let idBase = ent.name;
        let scopeDir = dir;
        if (ent.isDirectory()) {
          const cand = ['SKILL.md', 'skill.md', 'Skill.md', 'README.md', 'index.md'].map((n) => path.join(dir, ent.name, n));
          for (const c of cand) {
            try { await fsp.access(c, fs.constants.R_OK); file = c; break; } catch { /* */ }
          }
          if (!file) continue;
        } else if (ent.isFile()) {
          if (!/\.(md|markdown|txt)$/i.test(ent.name)) continue;
          // allow loose .md skills in skills folders
          file = path.join(dir, ent.name);
          idBase = ent.name.replace(/\.(md|markdown|txt)$/i, '');
        } else {
          continue;
        }
        const parsed = await readSkillFile(file);
        if (!parsed) continue;
        const fm = parsed.meta || {};
        const name = String(fm.name || idBase || path.basename(file, path.extname(file))).trim();
        const id = String(fm.id || name || idBase).trim().replace(/\s+/g, '-').toLowerCase() || ('skill-' + crypto.randomUUID().slice(0, 8));
        if (seen.has(id)) continue;
        seen.add(id);
        let description = String(fm.description || '').trim();
        if (!description) {
          const first = parsed.body.split(/\r?\n/).find((l) => l.trim() && !/^#/.test(l.trim()));
          description = (first || parsed.body || '').trim().slice(0, 180);
        }
        const relScope = workspace && dir.startsWith(path.resolve(workspace)) ? 'workspace' : 'global';
        out.push({
          id,
          name: name || id,
          description: description || 'Custom skill',
          path: file,
          dir: scopeDir,
          scope: relScope,
          enabled: !disabled.has(id),
        });
      } catch {
        /* ignore bad skill */
      }
    }
  }
  out.sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === 'workspace' ? -1 : 1));
  return out;
}

async function loadSkill(id, { workspace = '', config = {} } = {}) {
  const skills = await discoverSkills({ workspace, config });
  const needle = String(id || '').trim().toLowerCase();
  const skill = skills.find((s) => s.id.toLowerCase() === needle || s.name.toLowerCase() === needle);
  if (!skill) throw new Error(`Skill not found: ${id}`);
  if (!skill.enabled) throw new Error(`Skill is disabled: ${skill.name}`);
  const parsed = await readSkillFile(skill.path);
  if (!parsed) throw new Error(`Could not read skill: ${skill.name}`);
  const content = parsed.body || '';
  const max = 120000;
  return {
    ok: true,
    id: skill.id,
    name: skill.name,
    description: skill.description,
    path: skill.path,
    scope: skill.scope,
    content: content.length > max ? content.slice(0, max) + '\n\n[... skill truncated ...]' : content,
  };
}

async function listSkillsSummary(opts = {}) {
  const skills = await discoverSkills(opts);
  return skills.map(({ id, name, description, scope, enabled, path: p }) => ({ id, name, description, scope, enabled, path: p }));
}

module.exports = {
  discoverSkills,
  listSkillsSummary,
  loadSkill,
  skillDirs,
};
