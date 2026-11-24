# LucidCode

> **A local-first desktop AI coding companion.** Open a folder, describe the outcome you want, and let LucidCode read, write, run, verify, and document the work inside that workspace.

<div align="center">

![version](https://img.shields.io/badge/version-1.0.1-2dd4bf?style=for-the-badge)
![electron](https://img.shields.io/badge/Electron-45-2dd4bf?style=for-the-badge)
![node](https://img.shields.io/badge/Node-%E2%89%A522.12-339933?style=for-the-badge)
![platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-7c5cff?style=for-the-badge)
![license](https://img.shields.io/badge/License-MIT-f5c351?style=for-the-badge)

[Demo](#demo) · [Overview](#overview) · [Architecture](#architecture) · [Quick start](#quick-start) · [Build a full project](#build-a-full-project-with-lucidcode) · [Configuration](#configuration) · [Tools](#built-in-tools) · [Build & release](#build--release)

</div>

---

## Demo

![LucidCode demo: install the app, ask Lucas AI to create a simple HTML/CSS/JS form, then review the generated form.html](demo.gif)

The short clip above shows the full loop: open a workspace, send `create a simple form using html css js`, watch the agent work through its steps, and inspect the generated `form.html`. The original, uncut screen recording is [Lucicode.mp4](Lucicode.mp4) (~2 min).

---

## Overview

LucidCode is an Electron application that turns a local OpenAI-compatible model service into an agent that works **inside your project folder**. It is designed around three ideas:

1. **Workspace-scoped** — every file operation is resolved relative to the folder you opened; `..` escapes are rejected in the main process.
2. **Human-in-the-loop** — reads are auto-approved, while edits, commands, and network calls can require a decision showing the exact path, diff, or command.
3. **Full delivery loop** — plan, edit, run, test, and summarize in one session, with visible steps, todos, token usage, and a persistent session history.

**Internal identities:** the product is branded *LucidCode*; the in-app assistant introduces itself as *Lucas AI, developed by Aniketh Dey*; user data is kept under the legacy `9Agent` folder for backward compatibility.

### Capabilities at a glance

| Area | What you get |
| --- | --- |
| Agent | Streaming answers, reasoning panel, tool calling, step budget (default 30), auto-retry on empty responses |
| Files | Read, write, exact-string edit with diff preview, tree listing, glob, and regex grep |
| Execution | PowerShell commands in the workspace with timeout (default 120 s, max 10 min) and process-tree kill on stop |
| Expertise | `consult_specialist` delegates frontend, backend, DevOps, database, QA, security, mobile, UI/UX, or architecture work to a role-matched model |
| Extensions | Discover and load Markdown **skills** and local **plugins** from global or workspace folders |
| Sessions | Multiple independent sessions, each with its own workspace/model, chat history, todos, and task queue |
| UX | Dark/light themes, file tree + preview, task panel, approval cards, sanitized Markdown, offline bundled renderer libraries |

---

## Architecture

LucidCode follows Electron's three-layer model. The renderer is sandboxed and has no direct access to Node APIs; it talks only to a small `window.agent` bridge exposed by `preload.js`. All privileged work (network, filesystem, processes) happens in the main process.

### 1. System architecture

```mermaid
flowchart TB
    subgraph RENDERER["Renderer process — sandboxed UI"]
        HTML["index.html + style.css<br/>theme-boot.js"]
        APP["app.js<br/>chat, markdown, approvals, file tree"]
    end

    subgraph BRIDGE["Context bridge — preload.js"]
        API["window.agent<br/>explicit IPC methods + event subscriptions"]
    end

    subgraph MAIN["Electron main process — main.js"]
        IPC["IPC handlers<br/>sessions, workspace, settings, approvals"]
        AGENT["src/agent.js<br/>agent loop + specialist routing"]
        TOOLS["src/tools.js<br/>tool executor + path sandbox"]
        ROUTER["src/router.js<br/>OpenAI-compatible SSE client"]
        STORE["src/store.js<br/>electron-store persistence"]
        EXT["src/skills.js + src/plugins.js<br/>extension discovery"]
    end

    subgraph RESOURCES["Local resources"]
        SERVICE["9router / compatible service<br/>http://127.0.0.1:20128/v1"]
        FILES["Open workspace<br/>files + shell"]
        CONFIG["%APPDATA%/9Agent/config.json<br/>settings, sessions, workspaces"]
    end

    HTML --> APP
    APP --> API
    API --> IPC
    IPC --> AGENT
    IPC --> STORE
    IPC --> FILES
    AGENT --> ROUTER
    AGENT --> TOOLS
    AGENT --> EXT
    ROUTER <--> SERVICE
    TOOLS --> FILES
    EXT --> FILES
    STORE <--> CONFIG
```

### 2. Startup and service bootstrap

```mermaid
flowchart TD
    A["App launch"] --> B["app.whenReady()"]
    B --> C["registerIpc() — expose safe handlers"]
    C --> D["createWindow() — load renderer/index.html"]
    D --> E["theme-boot.js applies saved theme<br/>no flash on startup"]
    D --> F["bootstrapRouter()"]
    F --> G["GET /models against configured Service URL"]
    G --> H{"Service reachable?"}
    H -->|Yes| I["Broadcast router:status = online"]
    H -->|No| J{"Start service with app enabled?"}
    J -->|No| K["Broadcast offline status<br/>user can click Start"]
    J -->|Yes| L["Locate 9router: global install,<br/>known bin path, or npx fallback"]
    L --> M["Spawn service and poll /models<br/>up to ~90 seconds"]
    M --> H
    I --> N["Open a workspace, pick a model,<br/>start chatting"]
    K --> N
```

### 3. Agent execution loop

```mermaid
flowchart TD
    S["chat:send: prompt + attachments + images"] --> V{"Workspace open?"}
    V -->|No| E1["Error: open a project folder first"]
    V -->|Yes| SEL["Resolve model by need<br/>tools / vision / image generation / coding"]
    SEL --> P["Append user message + task<br/>persist session immediately"]
    P --> LOOP["Step 1 .. maxSteps"]
    LOOP --> CTX["Build system prompt + trimmed history<br/>(120k character budget)"]
    CTX --> STREAM["streamChat: POST /chat/completions<br/>SSE text, reasoning, usage, tool calls"]
    STREAM --> DEC{"Tool calls returned?"}
    DEC -->|No| DONE["Emit done + run-end<br/>mark task completed, save session"]
    DEC -->|Yes| PERM["Classify tool: read / write / command / network"]
    PERM --> AUTO{"Auto-approved by settings?"}
    AUTO -->|Yes| EXEC["Execute tool in main process"]
    AUTO -->|No| ASK["Send approval-request with exact detail<br/>Allow once / Always allow / Deny"]
    ASK --> USERDEC{"User decision"}
    USERDEC -->|Deny| DENY["Feed 'Denied by user' back to model<br/>no retry of that call"]
    USERDEC -->|Allow| EXEC
    EXEC --> RESULT["Append tool result to history<br/>emit tool-result / todos / usage"]
    RESULT --> LOOP
```

For a deeper view of data flow, extension loading, and the release pipeline, see **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## Quick start

### Requirements

- **Windows 10/11 x64** for the Windows installer (macOS and Linux builds are also produced by CI)
- **Node.js 22.12+** and **npm 10+** for development (Node 24 recommended)
- A running **OpenAI-compatible local service** — `9router` by default at `http://127.0.0.1:20128/v1` — with at least one connected model/provider account and an API key

> LucidCode does not bundle model weights. It can attempt to install/start `9router` itself when **Start service with the app** is enabled; otherwise, start your compatible service manually.

### Run from source

```powershell
npm install
npm start
```

### Connect and start working

1. Confirm the local service is running (the status indicator in the sidebar turns online).
2. Open **Settings** (`Ctrl+,`) → **Connection**, set the **API key** and verify the **Service URL** (default `http://127.0.0.1:20128/v1`).
3. Click **Test connection**, then **Save settings**.
4. Choose **Open a project folder** on the welcome screen and select your project root.
5. Send a first prompt, for example `Read this project and explain its architecture.`
6. Approve edits or commands when prompted; LucidCode will work step by step and summarize the result.

---

## Build a full project with LucidCode

LucidCode is most effective when the work is driven as a complete delivery pipeline rather than one-off prompts. This is the recommended workflow for going from an idea to a shipped, documented project.

```mermaid
flowchart LR
    A["1. Define<br/>scope + acceptance criteria"] --> B["2. Design<br/>architecture + data contracts"]
    B --> C["3. Scaffold<br/>folders, configs, entry points"]
    C --> D["4. Implement<br/>small verified slices"]
    D --> E["5. Verify<br/>build + tests + lint + manual check"]
    E -->|Fail| D
    E -->|Pass| F["6. Document<br/>README + flowcharts + runbook"]
    F --> G["7. Package<br/>installer / portable / CI artifacts"]
    G --> H["8. Iterate<br/>todos, sessions, bug fixes"]
    H --> D
```

### Suggested prompt sequence

| Phase | Prompt to send | What LucidCode does |
| --- | --- | --- |
| 1. Scope | `Plan a complete project for <idea>. Write requirements, constraints, and acceptance criteria into docs/REQUIREMENTS.md.` | Uses `list_files` / `read_file` to understand the folder, then `write_file` for the spec |
| 2. Design | `Design the architecture: modules, interfaces, data model, and risk areas. Save it to docs/ARCHITECTURE.md with Mermaid flowcharts.` | Produces a design doc; `consult_specialist` can cover frontend, backend, database, DevOps, security, and QA in parallel roles |
| 3. Scaffold | `Scaffold the project structure and configuration files. Do not implement business logic yet.` | Creates directories and bootstraps with `write_file`, tracked via `update_todos` |
| 4. Implement | `Implement slice 1: <feature>. Read the related files first, make focused edits, then run the build.` | Uses `edit_file` with exact diffs, runs commands with approval, and fixes what breaks |
| 5. Verify | `Run the full build and test suite. If anything fails, diagnose and fix it, then re-run verification.` | Executes the project's own scripts; repeats until green |
| 6. Document | `Write a professional README with features, setup, usage, configuration, security notes, and flowcharts.` | Ships documentation as part of the deliverable |
| 7. Package | `Build the release artifacts and list the generated files with their sizes.` | Runs `npm run build` / platform scripts and reports output |

### Working rules baked into the agent

- Read before editing; `edit_file` requires an exact `old_string` match unless `replace_all` is set.
- After every change, verify with the project's build, tests, or linter, and fix regressions.
- For multi-step work, keep the Tasks panel current with `update_todos`.
- Never invent file contents or command output — if it needs data, it reads or runs it.
- Destructive commands (`delete`, `reset --hard`, force push, format) are not run unless explicitly requested.
- On completion, the answer is a short summary of **what changed** and **how it was verified**, not a dump of whole files.

---

## Configuration

Settings are stored in `%APPDATA%\9Agent\config.json` (open with **Settings → Data folder**). Deleting that file resets settings and sessions. API keys are encrypted at rest when Electron `safeStorage` is available.

| Setting | Default | Description |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:20128/v1` | OpenAI-compatible service endpoint |
| `apiKey` | empty | Credential sent only to the configured service URL |
| `model` | empty | Active model id (also resolved automatically per prompt) |
| `temperature` | `0.4` | Sampling temperature |
| `maxSteps` | `30` | Agent step budget, clamped to 1–100 |
| `autoApproveReads` | `true` | Auto-approve reads, listing, search, todos, skills |
| `autoApproveWrites` | `false` | Auto-approve `write_file` / `edit_file` |
| `autoApproveCommands` | `false` | Auto-approve `run_command`, `web_fetch`, and plugin tools |
| `autoStartRouter` | `true` | Try to install/start the local service on launch |
| `theme` | `dark` | `dark` or `light`, applied before first paint |
| `lastWorkspace` | empty | Last opened project folder |
| `recentModels` | empty | Recently used model ids |

Approval dialogs support **Allow once**, **Always allow** (persists the relevant auto-approve setting), and **Deny**.

---

## Built-in tools

| Tool | Kind | Purpose |
| --- | --- | --- |
| `read_file` | read | Numbered file content with `offset` / `limit` |
| `write_file` | write | Create or fully replace a file |
| `edit_file` | write | Exact-string replacement with diff preview; `replace_all` optional |
| `list_files` | read | Indented folder tree |
| `glob_files` | read | Find files with patterns such as `**/*.ts` |
| `grep_files` | read | Regex search with `path:line` results |
| `run_command` | command | PowerShell command in the workspace, timeout and kill support |
| `web_fetch` | network | Fetch documentation/pages as readable text |
| `update_todos` | read | Keep the Tasks panel synchronized |
| `list_skills` | read | Discover workspace/global skills |
| `use_skill` | read | Load a skill's full Markdown instructions |
| `consult_specialist` | read | Delegate a domain task to a role-matched model |
| `plugin_*` | command | Additional tools contributed by local plugins |

All file paths passed to tools must be relative to the workspace root; the main process validates them with `path.resolve` / `path.relative` checks before access.

---

## Security model

```mermaid
sequenceDiagram
    participant U as User
    participant R as Renderer
    participant M as Main process (IPC)
    participant A as Agent
    participant T as Tool executor

    U->>R: Send prompt / approve action
    R->>M: agent.send(payload) via window.agent
    M->>A: runAgent(session, settings)
    A->>M: requestApproval(tool call)
    M->>R: agent:event approval-request
    R->>U: Show exact command, path, or diff
    U->>R: Allow once / Always allow / Deny
    R->>M: approval.respond(decision)
    M->>A: resolve(decision)
    alt Approved
        A->>T: execute(name, args, signal)
        T-->>A: result (clipped, JSON)
    else Denied
        A-->>A: record "Denied by user"
    end
    A-->>R: text / reasoning / tool-result / usage / run-end
```

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- The renderer has no `fs`, `child_process`, or raw `ipcRenderer`; only `preload.js` functions are exposed
- CSP: `default-src 'self'`, `connect-src 'none'`, no remote scripts, no navigations away from the app shell
- Network access, file access, and process spawning occur only in the main process
- Tool paths are confined to the open workspace, including symlink/`realpath` checks for file preview
- Model output is sanitized with DOMPurify before rendering; Markdown/highlighting libraries are bundled locally
- API keys stay in local settings and are sent only to the configured service URL
- No telemetry; no cloud calls beyond the service you configure

---

## Project layout

```text
.
├─ main.js                    Electron main process: window, IPC, service lifecycle, agent runs
├─ preload.js                 contextBridge API — the only renderer surface
├─ src/
│  ├─ agent.js                system prompt, history trimming, tool loop, approvals, specialists
│  ├─ router.js               OpenAI-compatible client + SSE streaming
│  ├─ tools.js                file/shell/web tools, path sandbox, diff generation
│  ├─ store.js                settings, sessions, tasks, workspaces, encrypted key storage
│  ├─ skills.js               Markdown skill discovery and loading
│  ├─ plugins.js              local plugin discovery and tool execution
│  └─ mcp.js                  legacy MCP helper (not wired into the current app)
├─ renderer/
│  ├─ index.html              UI shell + Content-Security-Policy
│  ├─ theme-boot.js           early theme application (prevents flash)
│  ├─ style.css               dark/light theme and component styles
│  ├─ app.js                  UI logic, Markdown rendering, streaming, modals
│  ├─ assets/                 branded icons
│  └─ vendor/                 marked, DOMPurify, highlight.js (offline copies)
├─ build/                     installer script and packaging icon
├─ docs/ARCHITECTURE.md       extended flowcharts and data-flow reference
├─ .github/workflows/build.yml  CI matrix (Windows, Linux x64/arm64, macOS x64/arm64)
├─ check.js                   standalone API smoke test
└─ package.json               scripts + electron-builder configuration
```

---

## Build & release

```powershell
# Unpacked Windows app for quick testing
npm run pack

# Windows installer + portable executable (output in dist/)
npm run build

# Platform-specific builds
npm run build:win
npm run build:mac
npm run build:linux
```

| Target | Artifact example | Notes |
| --- | --- | --- |
| Windows NSIS | `LucidCode-Setup-1.0.1.exe` | Per-user install, optional desktop/start-menu shortcuts |
| Windows portable | `LucidCode-Portable-1.0.1.exe` | No installation required |
| macOS | `LucidCode-1.0.1-mac-arm64.dmg` / `.zip` | Developer-tools category, unsigned |
| Linux | `LucidCode-1.0.1-linux-x64.deb` / `.tar.gz` | Unsigned |

GitHub Actions (`.github/workflows/build.yml`) builds all five platform/architecture combinations on `workflow_dispatch` and uploads them as artifacts. Builds are unsigned, so Windows SmartScreen or macOS Gatekeeper may warn until you sign the binaries.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **"LucidCode could not authenticate" (401)** | Create/copy an active key from your service and paste it in **Settings → Connection** |
| **"Cannot reach the LucidCode service"** | Start your local service or click **Start**; confirm the **Service URL** (default `http://127.0.0.1:20128/v1`) |
| **"The selected model needs a provider account that is not connected yet"** | Open **Manage providers** in the model picker, connect the provider, then pick the model again |
| **Model answers but never uses tools** | Choose a tool-capable model; some small or reasoning-only models ignore tool definitions |
| **The agent asks for every step** | Enable **Auto-approve edits** for a trusted workspace, or choose **Always allow** in the dialog |
| **A command hangs** | `run_command` times out after 120 s by default (max 10 min) and kills the process tree; use **Stop** |
| **The agent stops after 30 steps** | Raise `maxSteps` or ask it to continue; step state is preserved in the session |

Quick API check without the UI — set `BASE_URL`, `API_KEY`, and `MODEL` at the top of `check.js` first:

```powershell
node .\check.js
```

---

## FAQ

**Does LucidCode send my code to the cloud?**  
No. It talks only to the OpenAI-compatible endpoint you configure (by default a local service on `127.0.0.1`). File content stays in your workspace.

**Can I use my own model gateway?**  
Yes. Set any OpenAI-compatible base URL in **Settings → Connection**, as long as it supports `GET /models`, streaming `POST /chat/completions`, and tool/function calling.

**Where are sessions stored?**  
In `%APPDATA%\9Agent\config.json`, together with settings, workspaces, and extension preferences. This legacy path is intentional to preserve existing local data.

**Can I extend it?**  
Yes. Add Markdown skills under `.lucidcode/skills` (or the other supported skill folders) and local plugins with a manifest. Both are discovered at the start of each agent run.

---

## License & author

MIT · Developed by **Aniketh Dey** (`deyaniketh320@gmail.com`)

> Need the detailed diagrams? Open [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
