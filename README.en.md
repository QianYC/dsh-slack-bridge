# dsh-slack-bridge

English | [中文](README.md)

Use [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) from Slack: a Socket Mode Slack bot that obeys only its owner and hands every message to DSH agents.

## Features

- **Two kinds of sessions**
  - Channels and threads: the bot runs its own sessions with `dsh --profile headless`. It always replies when mentioned; for other channel messages the agent decides whether a reply is warranted (it answers `NO_REPLY` when not). One session per thread; top-level channel messages share one rolling session.
  - DSH web sessions: `/ls` lists the sessions in the DSH web "默认工作区" (default workspace), `/ss <n>` binds the channel or DM to one of them, `/ss new` creates one (full access by default, `/ss new safe` for the default preset). Messages appear in the web UI and the answers come back to Slack.
- **DM auto-routing**: every DM is first classified by a light model and delivered to the most relevant web session, or to a new one. Replies start with `【session title】`. `/ss move <n>` withdraws the last message from the wrong session, re-delivers it, and records the correction for future routing; `/ss off` / `/ss auto` turn routing off or on. Archived sessions are skipped.
- **Fully asynchronous**: a message is submitted to its session immediately, as a steer into a running turn or as a new turn when idle. One background watcher per session forwards the newest answer when the session stops, and resumes from its saved cursor after a restart.
- **Error reporting**: a failed turn (model call failure, request too large, rate limit, and so on) is posted to Slack with its cause and a next step; an unreachable DSH web server and process-level errors are reported to the owner.
- **Files and images**: local images and files referenced in an answer are uploaded to Slack; images and files sent in Slack are downloaded for the agent.
- **Loopback Slack API**: `POST http://127.0.0.1:3091/api` (`{method, params}`, header `x-bridge-token` from `state/http-token`). DSH sessions, including sandboxed ones, send and read Slack through it without ever seeing the bot token.
- **External hooks**: local apps can register (`POST /hook`) to receive owner messages in their threads, top-level messages matching a trigger, and Block Kit actions whose `action_id` starts with `hook:<name>:`.
- **Always on**: `run-bot.ps1` keeps `slack run` alive (restart with back-off), for example from a Windows scheduled task. To load code changes, create `state/restart-request`; the bot exits when idle and the runner starts it again.

## Architecture

### Overview

```mermaid
flowchart TB
  owner(["Owner<br/>DMs · channels · threads"])
  subgraph bridge["dsh-slack-bridge (node app.js)"]
    entry["Event intake<br/>owner only · dedupe"]
    dispatch{"Dispatcher"}
    router["router.js<br/>DM intent router"]
    runner["Headless runner<br/>queued per conversation · limited concurrency"]
    submit["Async delivery<br/>submitToWeb"]
    watch["Session watchers<br/>one per web session"]
    api["Loopback API 127.0.0.1:3091<br/>/api · /hook"]
    store[("state/<br/>bindings · pending messages<br/>watcher cursors · corrections")]
  end
  llm["Router model<br/>OpenAI Responses-compatible endpoint"]
  headless["The bot's own DSH sessions<br/>dsh --profile headless"]
  web["DSH web server<br/>sessions in the default workspace"]
  apps["Local apps<br/>(external hooks)"]

  owner <-->|"Socket Mode (slack run)"| entry
  entry --> dispatch
  dispatch -->|"top-level DM · auto-routing on"| router
  dispatch -->|"bound to a web session"| submit
  dispatch -->|"everything else"| runner
  router -.->|"/v1/responses"| llm
  router --> submit
  runner --> headless
  submit -->|"session/prompt"| web
  watch -->|"session/wait"| web
  web -.->|"send and read Slack without the bot token"| api
  headless -.-> api
  api -->|"matching messages and button clicks"| apps
```

The bridge does no task work itself. It decides where a message goes and where the result comes back; execution stays in DSH sessions, and the router model makes one light classification.

### The path of one message

```mermaid
flowchart TD
  m["Slack message"] --> o{"From the owner?"}
  o -->|no| drop["Ignored"]
  o -->|yes| h{"Matches an external hook?<br/>registered thread · trigger"}
  h -->|yes| hook["Forwarded to the local app"]
  h -->|no| c{"Command?<br/>/ls · /ss · reset"}
  c -->|yes| cmd["Run it and reply"]
  c -->|no| dm{"Top-level DM<br/>with auto-routing on?"}
  dm -->|yes| route["Intent routing<br/>pick or create a web session<br/>(the bot's own session on error)"]
  dm -->|no| b{"Bound to a web session?"}
  route --> sub["Async delivery to the web session"]
  b -->|yes| sub
  b -->|no| bot["The bot's own session<br/>one per thread · rolling at top level"]
  bot --> must{"DM or @mention?"}
  must -->|yes| reply["Always replies"]
  must -->|no| judge["The agent decides<br/>answers NO_REPLY when not needed"]
```

### DM intent routing

```mermaid
flowchart TD
  corr[("Corrections<br/>state/router.json")] -.-> ask
  start["Top-level DM"] --> pin{"Manual /ss within 10 minutes?"}
  pin -->|yes| manual["Stay in the chosen session"]
  pin -->|no| ask["Router model<br/>candidate titles (up to 12) · current session<br/>recent DM lines · past corrections"]
  ask -->|"current, or a short message under 0.5 confidence"| cur["Current session"]
  ask -->|route| pick["Picked session"]
  ask -->|new| fresh["New web session"]
  ask -.->|"failed after one retry"| fb{"Does the message name a session?"}
  fb -->|yes| named["Named session"]
  fb -->|no| cur
  cur --> tag["Delivered; the reply starts with 【session title】"]
  pick --> tag
  fresh --> tag
  named --> tag
  manual --> tag
  tag -.->|"misrouted: /ss move n"| move["Withdrawn and re-sent to the right session<br/>and recorded as a correction"]
```

The model sees only session titles: session contents drift and absorb misrouted messages, and measured less accurate.

### Asynchronous delivery and replies

```mermaid
sequenceDiagram
  autonumber
  participant U as Owner (Slack)
  participant B as dsh-slack-bridge
  participant W as DSH web session
  participant M as Session watcher
  U->>B: Message (files and images allowed)
  B->>B: Download attachments, add 👀
  B->>W: session/prompt
  alt Session is running
    W-->>B: steer: seen at its next step
    B-->>U: Added to the running task, one reply when done
  else Session is idle
    W-->>B: A new turn starts
  end
  B->>M: Register the waiter, cursor saved in state/watchers.json
  Note over B: The dispatcher is done and does not wait for the answer
  loop session/wait, up to 25 s each
    M->>W: Wait from the cursor
    alt Waiting for approval or an answer
      M-->>U: Ask the owner to handle it on the web (once per stop)
    else Session stopped
      W-->>M: Newest answer + turn/end records since the cursor
    end
  end
  M-->>U: 【session title】 failure cause and next step (if any) + answer + files
```

### Always on, and recovery

```mermaid
flowchart LR
  task["Windows scheduled task<br/>at logon · check every 5 minutes"] --> ps["run-bot.ps1<br/>single instance · watchdog · back-off restarts"]
  ps --> sr["slack run"] --> app["node app.js"]
  app <--> st[("state/<br/>pending.json unfinished messages<br/>watchers.json watcher cursors<br/>sessions.json · web-bindings.json")]
  flag["state/restart-request"] -.->|"exit when idle"| app
  app -.->|"restarted: replays messages<br/>and resumes watchers"| ps
```

### Design notes

Several choices are close to the design of [DeepSeek Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype):

| This project | Super-agent counterpart |
|---|---|
| The router model only decides where a message goes; execution stays in the sessions | The main Session evaluates and dispatches; each Ticket runs in its own Executor Session (Router / Worker) |
| One session per thread; follow-ups go straight in | Threads and Subscriptions: later discussion reaches its Ticket directly |
| A busy session receives a message as a steer | An Input reaches the Executor at its next step |
| Unfinished messages and watcher cursors persist and resume after a restart | Work is stored first, then done; it recovers after a restart |
| `NO_REPLY`: speak only when needed | Take as little human attention as possible |
| Owner only; sessions use the loopback API and never see the token | The Policy's allowed lists; Executors reach outside services through wrapped commands, and execution variables hold no credentials |

### Code layout

- `app.js`: Slack events, queues, asynchronous delivery and watchers, commands, hooks, the loopback API.
- `dsh-web.js`: RPC client for the DSH web server (sessions, submit, wait, turn results).
- `router.js`: DM intent router (candidate session titles + recent DM lines + past corrections → a session or a new one).
- `util.js`: shared helpers.
- `run-bot.ps1`: Windows keepalive runner.
- `manifest.json`: Slack app manifest (scopes, events, `/ls` and `/ss`).

## Requirements

- Node.js 22 or newer (DSH 0.2.3 needs 24.22.3+ or 26.13.1+).
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): `npm install -g @deepseek-ai/dsh`, with working `dsh --profile headless` and `dsh web` (web sessions need the latter running).
- The [Slack CLI](https://docs.slack.dev/tools/slack-cli/), logged in, and a Slack workspace where you can install apps.
- DM auto-routing needs an OpenAI Responses-compatible endpoint (default `http://127.0.0.1:4141/v1`, for example [copilot-api](https://github.com/ericc-ch/copilot-api)).

Only used on Windows so far: `run-bot.ps1`, the default DSH install path (`%APPDATA%\npm`) and process matching are Windows-specific. `app.js` itself runs elsewhere if you set `dshBin` and replace the runner.

## Setup

```sh
git clone https://github.com/QianYC/dsh-slack-bridge.git
cd dsh-slack-bridge
npm install
slack run            # on first run, create and install the app from manifest.json; note its app id
```

Copy `bot.config.example.json` to `bot.config.json` and fill it in:

| Field | Meaning |
|---|---|
| `owner` | **Required.** The Slack user (`U…`) the bot obeys; everyone else and every bot is ignored |
| `slackAppId` | Used by `run-bot.ps1` for `slack run --app <id>` |
| `workdir` | Default working directory of the bot's own sessions (default: home directory) |
| `channelWorkdirs` | Per-channel working directories: `{ "<channel id>": "<dir>" }` |
| `botSessionsRoot` | Store for the bot's sessions (default `~/.dsh/slack-bot-sessions`, separate from the web server's to avoid write-lock conflicts) |
| `dshBin` | DSH entry `lib/bin.js` (default `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js`) |
| `dshWebUrl` | DSH web server (default `http://127.0.0.1:3080`) |
| `routerLlmUrl` / `routerModel` | Endpoint and model of the DM router |
| `permissionMode` | Permission mode of the bot's own sessions (default `workspace-write`) |
| `promptNote` | Appended to the stamp of every message delivered to a web session, e.g. `Reply in English`. It reaches every turn; a user-global `AGENTS.md` is read only at a session's first request, so later edits never reach sessions that are already open |
| `maxConcurrent` / `timeoutMs` | Concurrency and per-turn timeout |

Every field can be overridden with an environment variable: `DSH_BOT_OWNER`, `DSH_BOT_SLACK_APP_ID`, `DSH_BOT_WORKDIR`, `DSH_BOT_CHANNEL_WORKDIRS` (JSON), `DSH_BIN`, `DSH_WEB_URL`, `DSH_BOT_ROUTER_URL`, `DSH_BOT_ROUTER_MODEL`, and so on; see `CONFIG` at the top of `app.js`. The router's API key comes from `DSH_BOT_ROUTER_KEY` or `LOCAL_API_KEY`, else from copilot-api's own config.

### Always on (Windows)

Create a scheduled task that runs at logon and repeats every 5 minutes (`MultipleInstances` = `IgnoreNew`) with:

```
conhost.exe --headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <project>\run-bot.ps1
```

`conhost --headless` avoids empty terminal windows. Logs are in `logs/`: `bot.log` (bot events), `runner.log` (runner), `run-*.log` (console of each `slack run`).

## Commands

| Command | Effect |
|---|---|
| `/ls` | List the default workspace's sessions (pinned first, archived hidden) |
| `/ss <n or id>` | Bind this channel or DM to that web session |
| `/ss new` / `/ss new safe` | Create a web session (full access / default preset) and bind it |
| `/ss move <n>` | Re-deliver the last auto-routed message to that session and record the correction |
| `/ss auto` / `/ss off` | Turn DM auto-routing on / off (`off` also returns to the bot's own session) |
| `新会话` / `reset` | Start the bot's own session afresh in a channel; same as `/ss new` in a DM |

## Security

- Only `owner`'s messages are handled. Slack tokens are injected into the process by the Slack CLI and never written to the project directory.
- `state/` (bindings, pending messages, the loopback API token), `logs/` (message contents), `attachments/` and `bot.config.json` are git-ignored; do not commit them.
- `/ss new` gives the new session **full access** (`danger-full-access`): its agent may do anything without approval. Use `/ss new safe` when that is not wanted.
- The loopback API listens on `127.0.0.1` only and requires `x-bridge-token`; any local program that can read `state/http-token` can call Slack as the bot.

## License

MIT, see [LICENSE](LICENSE). Started from Slack's [Bolt for JavaScript blank template](https://github.com/slack-samples/bolt-js-blank-template).
