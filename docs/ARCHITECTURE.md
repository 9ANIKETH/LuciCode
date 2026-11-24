# LucidCode — Architecture & Flowcharts

This document is the visual companion to the root [README.md](../README.md). It explains how requests, data, tools, and releases move through the system. All diagrams are **Mermaid**, so they render directly on GitHub, in most Markdown viewers, and in editors with Mermaid support.

> Diagram conventions: **blue/teal** = renderer/UI boundary, **purple** = main process, **amber** = decisions requiring user input, **green** = terminal success states. Node labels are quoted so parentheses and punctuation render safely.

---

## 1. End-to-end request lifecycle

A single prompt creates a session task, streams model output, appends tool results, and ends with a persisted summary. Events are pushed to the renderer over `agent:event`.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Renderer (app.js)
    participant Bridge as preload.js
    participant Main as main.js IPC
    participant Store as src/store.js
    participant Agent as src/agent.js
    participant Router as src/router.js
    participant Service as Local model service

    User->>UI: Type prompt, attach files/images
    UI->>Bridge: agent.send({sessionId, text, attachments, images})
    Bridge->>Main: ipcRenderer.invoke('chat:send')
    Main->>Store: getSession(sessionId)
    Main->>Main: Detect need: build / vision / image-gen / general
    Main->>Router: listModels() for capability-based pick
    Router->>Service: GET /v1/models
    Service-->>Router: Model list + capabilities
    Main->>Store: saveSession(user message + task), saveSettings(active model)
    Main->>UI: sessions:changed + tasks:changed + run-start
    Main->>Agent: runAgent({session, settings, emit, requestApproval, signal})

    loop Each agent step (maxSteps, default 30)
        Agent->>Agent: Build system prompt + trimHistory(120k chars)
        Agent->>Router: streamChat(messages, tools, temperature)
        Router->>Service: POST /v1/chat/completions (stream: true)
        Service-->>Router: SSE chunks: text / reasoning / tool_call / usage
        Router-->>Agent: Parsed event stream
        Agent-->>UI: step, text, reasoning, usage events

        alt Model requests a tool
            Agent->>Main: requestApproval(call) if not auto-approved
            Main-->>UI: approval-request (exact command/path/diff)
            UI-->>User: Show Allow once / Always allow / Deny
            User-->>UI: Decision
            UI->>Main: approval.respond({id, approved, always})
            Main-->>Agent: resolve(decision)
            Agent->>Agent: Execute tool or record denial
            Agent-->>UI: tool-start, tool-running, tool-result, todos
        else No tool calls
            Agent-->>UI: done + run-end(ok=true)
        end
    end

    Agent->>Main: Return usage summary
    Main->>Store: saveSession(final messages)
    Main->>UI: sessions:changed + task completed
```

### Event contract (`agent:event`)

| Event | Payload essentials | Renderer reaction |
| --- | --- | --- |
| `run-start` / `run-end` | `sessionId`, `ok`, `aborted`, `error` | Toggle Send/Stop, show final status |
| `step` | `step`, `maxSteps` | Update step counter |
| `text` / `reasoning` | incremental `text` | Append to answer / reasoning panel |
| `assistant` | `content`, `reasoning`, `toolCalls` | Finalize the message bubble |
| `tool-start` / `tool-running` / `tool-result` | `id`, `name`, `args`, `ok`, `summary` | Render tool cards and diffs |
| `approval-request` | `id`, `tool`, `kind`, `title`, `detail` | Open approval modal |
| `todos` | `todos[]` | Refresh Tasks panel |
| `usage` / `done` | token counters | Update token/step footer |

---

## 2. Model selection decision tree

The main process chooses a model per prompt. The UI does not expose a model picker in the composer; selection is capability-driven with explicit fallbacks.

```mermaid
flowchart TD
    A["Prompt received"] --> B{"Images attached?"}
    B -->|Yes| V["Score models for vision/multimodal"]
    B -->|No| C{"Image generation words?"}
    C -->|Yes| G["Score models for image generation,<br/>then vision fallback"]
    C -->|No| D{"Build/project keywords<br/>or no model configured?"}
    D -->|Yes| W["Score models for tools + coding"]
    D -->|No| K["Keep configured session model"]
    V --> P["Pick highest-scoring model id"]
    G --> P
    W --> P
    K --> P
    P --> Q{"Model resolved?"}
    Q -->|Yes| S["Persist as active model<br/>and run the agent"]
    Q -->|No| R["refreshRouter / ensureRouter:<br/>start service if enabled"]
    R --> T{"Service online now?"}
    T -->|Yes| U["Pick first compatible model<br/>excluding decision-only models"]
    T -->|No| X["Return friendly unavailability error"]
    U --> S
```

Specialist calls inside `src/agent.js` use a second scorer: role keywords (frontend, backend, devops, database, qa, ui_ux, security, mobile, architect, fullstack) are matched against model ids, with tool-capable `combo`/`coder` models preferred and decision-only models excluded.

---

## 3. Tool execution and permission sandbox

Every tool call crosses a trust boundary. Permissions are derived from the tool name, and all filesystem paths are resolved inside the workspace before execution.

```mermaid
flowchart TD
    CALL["Tool call from model"] --> PARSE{"Valid JSON arguments?"}
    PARSE -->|No| BAD["Return parse error to model"]
    PARSE -->|Yes| KIND["Classify: read / write / command / network"]
    KIND --> CHECK{"Allowed by auto-approve settings?"}
    CHECK -->|Yes| RUN
    CHECK -->|No| MODAL["Show approval modal<br/>command text, path, or diff"]
    MODAL --> DEC{"User choice"}
    DEC -->|Deny| DENIED["Push 'Denied by user'<br/>do not retry"]
    DEC -->|Allow once| RUN
    DEC -->|Always allow| SAVE["Persist matching auto-approve flag"] --> RUN
    RUN["Execute in main process"] --> SANDBOX{"Filesystem tool?"}
    SANDBOX -->|Yes| PATH["resolveInside(workspace, path)<br/>+ realpath + relative check"]
    PATH --> ESCAPE{"Outside workspace?"}
    ESCAPE -->|Yes| FAIL["Reject with 'outside folder' error"]
    ESCAPE -->|No| OK["Read / write file"]
    SANDBOX -->|No| EXEC["Run command / fetch URL / update todos<br/>with timeout + abort signal"]
    OK --> CLIP["Clip output, build summary + diff"]
    EXEC --> CLIP
    CLIP --> HISTORY["Append role:tool message<br/>emit tool-result"]
```

**Permission map**

| Kind | Tools | Default |
| --- | --- | --- |
| `read` | `read_file`, `list_files`, `glob_files`, `grep_files`, `update_todos`, `list_skills`, `use_skill`, `consult_specialist` | Auto-approved |
| `write` | `write_file`, `edit_file` | Approval required |
| `command` | `run_command`, `plugin_*` | Approval required |
| `network` | `web_fetch` | Approval required |

---

## 4. Extension discovery (skills and plugins)

Extensions are loaded at the start of each agent run and injected into the system prompt. Workspace-local files take precedence in discovery order; disabled ids are filtered out.

```mermaid
flowchart LR
    SETTINGS["store.extensions()<br/>enabled, extraPaths, disabled"] --> GLOBAL["Global folders<br/>~/.lucidcode, ~/.claude,<br/>~/.cursor, ~/.codex, %APPDATA%/lucidcode"]
    SETTINGS --> LOCAL["Workspace folders<br/>.lucidcode/skills, .claude/skills,<br/>.github/skills, skills/"]
    SETTINGS --> EXTRA["User-configured extraPaths"]
    GLOBAL --> SCAN["skills.js / plugins.js<br/>scan + parse manifests/frontmatter"]
    LOCAL --> SCAN
    EXTRA --> SCAN
    SCAN --> FILTER["Remove disabled ids<br/>deduplicate by id"]
    FILTER --> SKILLS["Skill summaries<br/>id, name, description, scope"]
    FILTER --> TOOLS["Plugin tool definitions<br/>prefixed with plugin_"]
    SKILLS --> PROMPT["System prompt:<br/>## Skills / ## Plugins sections"]
    TOOLS --> LIST["Append to tool list<br/>sent with /chat/completions"]
    SKILLS --> AGENT["Agent can call list_skills / use_skill"]
    TOOLS --> AGENT
```

Skills are Markdown files with optional YAML-style frontmatter (`name`, `description`, etc.). `use_skill` returns the full body into the conversation so the model can follow project-specific instructions.

---

## 5. Persistence and state flow

Settings, sessions, workspaces, and task queues share one `electron-store` file. The renderer always receives a sanitized public view.

```mermaid
flowchart TB
    subgraph UI["Renderer"]
        STATE["app.js in-memory state<br/>sessions, active session, tasks"]
    end
    subgraph IPC["Main process"]
        PUB["publicSession / publicSettings<br/>strip secrets"]
        EVENTS["sessions:changed,<br/>tasks:changed, settings:changed"]
    end
    subgraph DISK["%APPDATA%/9Agent/config.json"]
        SET["settings<br/>URL, key(enc), model, flags"]
        SESS["sessions[]<br/>messages, todos, taskQueue, workspace"]
        WS["workspaces[]"]
        EXT["extensions<br/>skills/plugins config"]
    end
    UI -->|invoke| IPC
    IPC -->|electron-store| DISK
    DISK -->|read on boot| IPC
    IPC -->|events| STATE
    SET --> KEY["API key encrypted at rest<br/>via Electron safeStorage"]
```

- `publicSession()` omits internal model state and copies arrays so the renderer cannot mutate stored objects.
- `publicSettings()` excludes the raw API key; the renderer can only change safe UI preferences through `settings:save`.
- Task completion is tracked twice: in the session's `taskQueue` and via `store.updateUserTask()`, kept in sync by the main process.

---

## 6. Build and release pipeline

Local builds use `electron-builder`; CI uses a five-job matrix triggered manually via `workflow_dispatch`.

```mermaid
flowchart TD
    SRC["Source + renderer/vendor assets"] --> NPM["npm ci<br/>Node 22, npm cache"]
    NPM --> LOCAL{"Local command"}
    LOCAL -->|npm run pack| DIR["dist/win-unpacked<br/>quick smoke test"]
    LOCAL -->|npm run build| WIN["dist/LucidCode-Setup-*.exe<br/>dist/LucidCode-Portable-*.exe"]
    NPM --> CI["GitHub Actions matrix"]
    CI --> W["windows-latest: NSIS + portable x64"]
    CI --> LX["ubuntu-latest: deb + tar.gz x64"]
    CI --> LA["ubuntu-24.04-arm: deb + tar.gz arm64"]
    CI --> MA["macos-14: dmg + zip arm64"]
    CI --> MX["macos-13: dmg + zip x64"]
    W --> UP["upload-artifact@v4"]
    LX --> UP
    LA --> UP
    MA --> UP
    MX --> UP
    UP --> REL["Unsigned release artifacts<br/>sign before public distribution"]
```

Packaging rules in `package.json`: `asar: true`, explicit `files` allowlist (`main.js`, `preload.js`, `src/**`, `renderer/**`, `build/**` assets), product id `com.lucidcode.desktop`, and arch-specific artifact names.

---

## 7. Trust boundaries at a glance

```mermaid
flowchart LR
    subgraph UNTRUSTED["Untrusted inputs"]
        M["Model output<br/>text, tool args"]
        P["User prompt + attachments"]
        W["Web pages fetched for docs"]
    end
    subgraph SANDBOX["Sandboxed renderer"]
        D["DOMPurify sanitization<br/>CSP: no remote scripts/connect"]
    end
    subgraph PRIVILEGED["Privileged main process"]
        V["Path validation + approval gate"]
        S["Shell with timeout + abort"]
    end
    subgraph LOCAL["Local machine"]
        F["Workspace files"]
        C["Config + encrypted API key"]
        N["Configured model service only"]
    end
    M --> D
    P --> V
    W --> D
    D --> V
    V --> F
    V --> S
    V --> N
    V --> C
```

**Invariants**

1. The renderer never imports `fs`, `child_process`, or raw `ipcRenderer`.
2. No file tool can resolve outside the open workspace; symlinks are checked with `realpath`.
3. Network calls go only to the configured service URL (from the main process) or an approved `web_fetch` URL.
4. Destructive commands require an explicit user request.
5. Model output is never inserted into the DOM without sanitization.

---

## 8. Known implementation notes

| Topic | Detail |
| --- | --- |
| Branding | `LucidCode` (app/window), `Lucas AI` (assistant identity), `9Agent` (legacy userData path) |
| Icons | Renderer icons live in `renderer/assets/`; packaging icon is `build/icon.png`; window icon falls back to PNG when `.ico` variants are absent |
| MCP | `src/mcp.js` exists but is not wired into the current runtime |
| `check.js` | Standalone smoke test for `/models` and `/chat/completions`; edit the `BASE_URL`, `API_KEY`, and `MODEL` constants at the top before running (the header comments describe an older env-var flow) |
| Context budget | `trimHistory()` keeps the most recent messages up to ~120k characters and drops leading orphan tool messages |
| Step budget | `maxSteps` is clamped to 1–100; on exhaustion the session can be continued |

---

Back to the [README](../README.md).
