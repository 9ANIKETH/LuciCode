# LucidCode

> **A local-first desktop AI coding companion.** Open a project folder, describe the outcome, and let LucidCode inspect, edit, run, verify, and document the work inside that workspace.

<div align="center">

![version](https://img.shields.io/badge/version-1.0.1-2dd4bf?style=for-the-badge)
![electron](https://img.shields.io/badge/Electron-45-2dd4bf?style=for-the-badge)
![node](https://img.shields.io/badge/Node-%E2%89%A522.12-339933?style=for-the-badge)
![platform](https://img.shields.io/badge/Windows%20%7C%20macOS%20%7C%20Linux-7c5cff?style=for-the-badge)
![license](https://img.shields.io/badge/License-MIT-f5c351?style=for-the-badge)

[Demo](#demo) · [Highlights](#highlights) · [How it works](#how-it-works) · [Quick start](#quick-start) · [Usage](#usage) · [Configuration](#configuration) · [Security](#security--privacy) · [Build](#build--release) · [Full documentation](README.md)

</div>

---

## Demo

![LucidCode demo: install the app, ask Lucas AI to create a simple HTML/CSS/JS contact form, then review the generated form.html](demo.gif)

*From prompt to reviewed code in one session.* Watch the original [Lucicode.mp4](Lucicode.mp4) screen recording for the uncut walkthrough.

---

## Highlights

| Capability | What it delivers |
| --- | --- |
| Workspace-scoped agent | All file operations resolve inside the opened folder; path escapes are rejected in the main process |
| Human-in-the-loop control | Reads are auto-approved; writes, commands, and network calls can require an explicit Allow once / Always allow / Deny decision |
| Full delivery loop | Plan, edit, run, test, and summarize in one session with visible steps, todos, and token usage |
| Specialist routing | `consult_specialist` delegates frontend, backend, DevOps, database, QA, security, mobile, UI/UX, or architecture tasks to role-matched models |
| Extensible by design | Markdown skills and local plugins are discovered from global and workspace folders at the start of each run |
| Persistent sessions | Multiple independent sessions, each with its own workspace, model, history, todos, and task queue |
| Private by default | Local settings and workspace files only; no telemetry and no calls beyond the configured OpenAI-compatible service |
| Offline-ready UI | Renderer bundles Marked, DOMPurify, and highlight.js locally; no remote scripts or fonts |

**Product identity:** the application is *LucidCode*; the in-app assistant introduces itself as *Lucas AI, developed by Aniketh Dey*. User data lives under the legacy `9Agent` folder for backward compatibility.

---

## How it works

LucidCode follows Electron's three-layer model. The renderer is sandboxed and has no direct Node access; it communicates through a small `window.agent` bridge. All privileged work happens in the main process.

```mermaid
flowchart LR
    U["User prompt / approval"] --> UI["Renderer<br/>chat, files, tasks, settings"]
    UI --> BR["preload.js<br/>window.agent bridge"]
    BR --> M["Electron main process<br/>IPC handlers + persistence"]
    M --> A["src/agent.js<br/>system prompt, tool loop, specialists"]
    A --> R["src/router.js<br/>OpenAI-compatible SSE streaming"]
    R <--> S["Local model service<br/>default 127.0.0.1:20128/v1"]
    A --> T["src/tools.js<br/>file / shell / web tools + sandbox"]
    T --> W["Open workspace"]
    A --> E["src/skills.js + src/plugins.js<br/>extensions"]
```

Each assistant turn builds a trimmed context (120k character budget), streams text, reasoning, usage, and tool calls, then executes approved tools and feeds results back into the loop until the task is done or the step budget is reached. For detailed diagrams and data flow, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Quick start

### Requirements

- **Node.js 22.12+** and **npm 10+** (Node 24 recommended) for development
- **Windows 10/11 x64** for the Windows installer; macOS and Linux artifacts are produced by CI
- A running **OpenAI-compatible local service** — `9router` by default at `http://127.0.0.1:20128/v1` — with a connected model/provider and API key

> LucidCode does not bundle model weights. With **Start service with the app** enabled, it can locate or install and start `9router` itself; otherwise start a compatible service manually.

### Run from source

```powershell
npm install
npm start
```

### Connect your service

1. Confirm the service status indicator in the sidebar is **online**.
2. Open **Settings** (`Ctrl+,`) → **Connection**, set the **API key**, and verify the **Service URL**.
3. Click **Test connection**, then **Save settings**.
4. Choose **Open a project folder** on the welcome screen and select your project root.
5. Send a prompt such as `Read this project and explain its architecture.`
6. Approve edits or commands when prompted; LucidCode reports what changed and how it verified it.

---

## Usage

### A complete delivery workflow

Use prompts that define scope, design, implementation slices, verification, documentation, and packaging — not one-off requests.

| Phase | Example prompt |
| --- | --- |
| Scope | `Plan a complete project for <idea>. Write requirements and acceptance criteria into docs/REQUIREMENTS.md.` |
| Design | `Design the architecture and save it to docs/ARCHITECTURE.md with Mermaid flowcharts.` |
| Scaffold | `Scaffold the project structure and configuration. Do not implement business logic yet.` |
| Implement | `Implement slice 1: <feature>. Read related files first, make focused edits, then run the build.` |
| Verify | `Run the full build and test suite. Diagnose and fix failures, then re-run verification.` |
| Document | `Write a professional README with features, setup, usage, configuration, security notes, and flowcharts.` |
| Package | `Build the release artifacts and list generated files with their sizes.` |

### Agent rules

- Read before editing; exact-string edits require a precise match unless `replace_all` is set.
- Verify every change with the project's build, tests, or linter, and fix regressions.
- Keep the Tasks panel current with `update_todos` for multi-step work.
- Never invent file contents or command output — the agent reads or runs to get data.
- Destructive commands (`delete`, `reset --hard`, force push, format) are not run unless explicitly requested.
- Completion means a short summary of **what changed** and **how it was verified**.

---

## Configuration

Settings are stored in `%APPDATA%\9Agent\config.json` (open with **Settings → Data folder**). Removing that file resets settings and sessions. API keys are encrypted at rest when Electron `safeStorage` is available.

| Setting | Default | Description |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:20128/v1` | OpenAI-compatible endpoint |
| `apiKey` | empty | Credential sent only to the configured service URL |
| `model` | empty | Active model id (also resolved per prompt) |
| `temperature` | `0.4` | Sampling temperature |
| `maxSteps` | `30` | Agent step budget, clamped to 1–100 |
| `autoApproveReads` | `true` | Auto-approve reads, listing, search, todos, skills |
| `autoApproveWrites` | `false` | Auto-approve `write_file` / `edit_file` |
| `autoApproveCommands` | `false` | Auto-approve `run_command`, `web_fetch`, plugin tools |
| `autoStartRouter` | `true` | Attempt to install/start the local service at launch |
| `theme` | `dark` | `dark` or `light`, applied before first paint |

Approval dialogs offer **Allow once**, **Always allow** (persists the matching auto-approve setting), and **Deny**; a denial is fed back to the model so the same call is not retried.

---

## Built-in tools

| Tool | Kind | Purpose |
| --- | --- | --- |
| `read_file` | read | Numbered content with `offset` / `limit` |
| `write_file` | write | Create or fully replace a file |
| `edit_file` | write | Exact-string replacement with diff preview |
| `list_files` | read | Indented folder tree |
| `glob_files` | read | Pattern matching such as `**/*.ts` |
| `grep_files` | read | Regex search with `path:line` results |
| `run_command` | command | PowerShell command in the workspace with timeout and kill support |
| `web_fetch` | network | Fetch a page as readable text |
| `update_todos` | read | Keep the Tasks panel synchronized |
| `list_skills` / `use_skill` | read | Discover and load Markdown skill instructions |
| `consult_specialist` | read | Delegate a domain task to a role-matched model |
| `plugin_*` | command | Tools contributed by local plugins |

All paths are relative to the workspace root and validated with `path.resolve` / `path.relative` before access.

---

## Security & privacy

```mermaid
sequenceDiagram
    participant U as User
    participant R as Renderer
    participant M as Main process
    participant A as Agent
    participant T as Tool executor
    U->>R: Prompt / approval decision
    R->>M: window.agent IPC
    M->>A: runAgent(session, settings)
    A->>M: requestApproval(tool call)
    M->>R: Show exact path, diff, or command
    U->>R: Allow once / Always allow / Deny
    R->>M: approval.respond(decision)
    A->>T: execute(name, args, signal)
    T-->>A: Clipped result
    A-->>R: text / reasoning / tool-result / usage / run-end
```

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- No `fs`, `child_process`, or raw `ipcRenderer` in the renderer; only `preload.js` functions are exposed
- CSP `default-src 'self'`, `connect-src 'none'`; no remote scripts, fonts, or navigations
- File, network, and process access happen only in the main process; tool paths are confined to the workspace, including symlink/`realpath` checks
- Markdown output is sanitized with DOMPurify before rendering
- API keys stay local and are sent only to the configured service URL; no telemetry

---

## Build & release

```powershell
npm run pack        # Unpacked Windows app for quick testing
npm run build       # Windows NSIS installer + portable executable
npm run build:win   # Windows only
npm run build:mac   # macOS only
npm run build:linux # Linux only
```

| Target | Artifact example | Notes |
| --- | --- | --- |
| Windows NSIS | `LucidCode-Setup-1.0.1.exe` | Per-user install, optional shortcuts |
| Windows portable | `LucidCode-Portable-1.0.1.exe` | No installation required |
| macOS | `LucidCode-1.0.1-mac-arm64.dmg` / `.zip` | Developer-tools category, unsigned |
| Linux | `LucidCode-1.0.1-linux-x64.deb` / `.tar.gz` | Unsigned |

GitHub Actions (`.github/workflows/build.yml`) builds all platform/architecture combinations on `workflow_dispatch` and uploads them as artifacts. Unsigned binaries may trigger SmartScreen or Gatekeeper warnings until the app is signed.

---

## Project layout

```text
.
├─ main.js                    Electron main process: window, IPC, service lifecycle
├─ preload.js                 contextBridge API — the renderer's only privileged surface
├─ src/
│  ├─ agent.js                system prompt, history trimming, tool loop, approvals
│  ├─ router.js               OpenAI-compatible SSE client
│  ├─ tools.js                file/shell/web tools, path sandbox, diff generation
│  ├─ store.js                settings, sessions, tasks, encrypted key storage
│  ├─ skills.js               Markdown skill discovery
│  ├─ plugins.js              local plugin discovery and execution
│  └─ mcp.js                  legacy MCP helper (not wired into the current app)
├─ renderer/                  UI shell, theme boot, styles, logic, offline vendor libs
├─ build/                     installer script and packaging icons
├─ docs/ARCHITECTURE.md       extended flowcharts and data-flow reference
├─ demo.gif                   short demo captured from Lucicode.mp4
├─ Lucicode.mp4               original screen recording
└─ package.json               scripts and electron-builder configuration
```

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **LucidCode could not authenticate (401)** | Copy an active key from your service into **Settings → Connection** |
| **Cannot reach the LucidCode service** | Start the service or click **Start**; verify the **Service URL** |
| **Model needs a provider account that is not connected** | Open **Manage providers**, connect the provider, then pick the model again |
| **Model answers but never uses tools** | Choose a tool-capable model; some small/reasoning-only models ignore tool definitions |
| **Approval requested for every step** | Enable **Auto-approve edits** for a trusted workspace or choose **Always allow** |
| **A command hangs** | `run_command` times out after 120 s by default (max 10 min); use **Stop** |
| **Agent stops after 30 steps** | Raise `maxSteps` or ask it to continue; step state is preserved |

For extended documentation, prompts, and the Bengali quick start, see the [main README](README.md).

---

## License & author

MIT · Developed by **Aniketh Dey** · `deyaniketh320@gmail.com`
