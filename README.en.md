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

## How it works

```
Slack ──Socket Mode── slack run ── node app.js ─┬─ dsh --profile headless …   (the bot's own sessions)
                                                ├─ DSH web server /api/*      (web sessions: submit, wait, list)
                                                ├─ router model /v1/responses (DM intent)
                                                └─ 127.0.0.1:3091/api         (Slack API for DSH sessions)
```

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
