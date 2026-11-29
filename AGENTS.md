# AGENTS.md

Guidance for coding agents working in this repository.

## What this is

dsh-slack-bridge: an owner-only Socket Mode Slack bot whose replies come from DeepSeek Harness (DSH) agents. See README.md for features, configuration, and commands.

- `app.js`: Slack events, queues, asynchronous delivery to DSH web sessions and their watchers, commands, the loopback Slack API.
- `dsh-web.js`: RPC client for the DSH web server (`/api/<method>` with a signed browser cookie).
- `router.js`: DM intent router.
- `util.js`: helpers shared by the modules (JSON state files, `clip`, `errText`).
- `run-bot.ps1`: Windows keepalive for `slack run`. Keep it ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 scripts as the ANSI code page.

## Rules

- Never commit `bot.config.json`, `state/`, `logs/`, `attachments/`, tokens, or Slack ids of real users.
- Deployment-specific values belong in `bot.config.json` or `DSH_BOT_*` environment variables, not in code.
- Load code changes with `state/restart-request` (the bot exits when idle and the runner restarts it).

## Before you finish

Run `node --check app.js router.js dsh-web.js` and `npm run lint`.
