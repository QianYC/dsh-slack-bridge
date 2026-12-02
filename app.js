// dsh-slack-bridge: a Socket Mode Slack bot whose brain is DeepSeek Harness (`dsh --profile headless`).
//
// Run with the Slack CLI from this directory (it injects SLACK_BOT_TOKEN / SLACK_APP_TOKEN):
//   slack run --app <your app id>
// run-bot.ps1 keeps `slack run` alive (e.g. from a Windows scheduled task). Deployment settings
// live in bot.config.json (see bot.config.example.json) or DSH_BOT_* environment variables.
//
// Behaviour
// - Only messages from OWNER are handled; everyone else (and every bot) is ignored.
// - Direct messages and messages that @mention the bot always get a reply.
// - Other channel messages go to the agent too; it answers NO_REPLY when no reply is warranted.
// - Top-level messages (channel or DM) get top-level replies and share one rolling session per
//   conversation (rotated after ROLLING_IDLE_MS idle); "新会话" / "reset" starts fresh.
//   Messages inside a thread are answered in that thread, one session per thread.
//
// Operations
// - Hot reload is disabled (.slack/hooks.json). To load code changes, create state/restart-request:
//   the bot exits once idle and run-bot.ps1 restarts it.
// - state/bot.pid: a new instance stops any previous app.js instance (orphans of `slack run`).
// - state/pending.json: messages not finished yet; replayed after a restart or crash.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { App, LogLevel } from '@slack/bolt';
import { createDshWebClient } from './dsh-web.js';
import { createRouter } from './router.js';
import { clip, errText, loadJson, saveJson } from './util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Deployment settings: DSH_BOT_* environment variables first, then bot.config.json beside this
// file (not committed; copy bot.config.example.json), then generic defaults.
const FILE_CONFIG = (() => {
  const file = path.join(HERE, 'bot.config.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e?.code === 'ENOENT') return {};
    throw new Error(`cannot read ${file}: ${e?.message ?? e}`);
  }
})();
const setting = (envName, key, fallback) =>
  process.env[envName] ?? FILE_CONFIG[key] ?? fallback;
const jsonSetting = (envName, key, fallback) =>
  process.env[envName] !== undefined
    ? JSON.parse(process.env[envName])
    : (FILE_CONFIG[key] ?? fallback);

const CONFIG = {
  // Slack user id whose messages the bot obeys; everyone else is ignored. Required.
  owner: setting('DSH_BOT_OWNER', 'owner', ''),
  // Default working directory for the bot's own headless dsh sessions.
  workdir: setting('DSH_BOT_WORKDIR', 'workdir', os.homedir()),
  dshBin: setting(
    'DSH_BIN',
    'dshBin',
    path.join(
      process.env.APPDATA ?? '',
      'npm',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'lib',
      'bin.js',
    ),
  ),
  // Bot-only overlay: keeps bot sessions in a separate store the DSH web server never write-locks.
  // Generated at startup (state/dsh-bot.patch.yml) unless a file is given.
  dshPatch: setting('DSH_BOT_PATCH', 'dshPatch', ''),
  botSessionsRoot: setting(
    'DSH_BOT_SESSIONS_ROOT',
    'botSessionsRoot',
    path.join(os.homedir(), '.dsh', 'slack-bot-sessions'),
  ),
  permissionMode: setting(
    'DSH_BOT_PERMISSION_MODE',
    'permissionMode',
    'workspace-write',
  ),
  timeoutMs: Number(setting('DSH_BOT_TIMEOUT_MS', 'timeoutMs', 30 * 60 * 1000)),
  maxConcurrent: Number(setting('DSH_BOT_MAX_CONCURRENT', 'maxConcurrent', 3)),
  contextLimit: 15,
  chunkSize: 3500,
  dshWebUrl: setting('DSH_WEB_URL', 'dshWebUrl', 'http://127.0.0.1:3080'),
  // DM intent router: a light model behind a local OpenAI Responses-compatible endpoint.
  routerLlmUrl: setting(
    'DSH_BOT_ROUTER_URL',
    'routerLlmUrl',
    'http://127.0.0.1:4141/v1',
  ),
  routerModel: setting('DSH_BOT_ROUTER_MODEL', 'routerModel', 'gpt-6-luna'),
  // Appended to the "[来自 Slack，<time>]" stamp of every message delivered to a DSH web session,
  // e.g. "请用简体中文回复". It reaches every turn, unlike a user-global AGENTS.md, which a session
  // only reads at its first request (later external edits never reach long-lived sessions).
  promptNote: setting('DSH_BOT_PROMPT_NOTE', 'promptNote', ''),
  // Per-channel working directories for the bot's own sessions: { "<channel id>": "<dir>" }.
  channelWorkdirs: jsonSetting(
    'DSH_BOT_CHANNEL_WORKDIRS',
    'channelWorkdirs',
    {},
  ),
};
if (!/^[UW][A-Z0-9]+$/.test(CONFIG.owner)) {
  throw new Error(
    'Set the owner Slack user id (DSH_BOT_OWNER or "owner" in bot.config.json); the bot obeys only that user.',
  );
}

const workdirFor = (channel) =>
  CONFIG.channelWorkdirs[channel] ?? CONFIG.workdir;

const STATE_DIR = path.join(HERE, 'state');
fs.mkdirSync(STATE_DIR, { recursive: true });
if (!CONFIG.dshPatch) {
  CONFIG.dshPatch = path.join(STATE_DIR, 'dsh-bot.patch.yml');
  fs.writeFileSync(
    CONFIG.dshPatch,
    [
      "# Generated by app.js at startup: keeps the bot's headless sessions out of the shared",
      '# ~/.dsh/sessions store, so the DSH web server never lists, loads, or write-locks them.',
      '- id: session-persistence-jsonl',
      '  config:',
      `    root: ${JSON.stringify(CONFIG.botSessionsRoot)}`,
      '',
    ].join('\n'),
  );
}
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const PENDING_FILE = path.join(STATE_DIR, 'pending.json');
const PID_FILE = path.join(STATE_DIR, 'bot.pid');
const RESTART_FLAG = path.join(STATE_DIR, 'restart-request');
const LOG_FILE = path.join(HERE, 'logs', 'bot.log');
const RESET_WORDS = new Set(['reset', '/reset', '新会话', '重置', '新对话']);
const NO_REPLY = 'NO_REPLY';
const ROLLING_IDLE_MS = 12 * 60 * 60 * 1000; // top-level conversations start a new session after 12 h idle
const REPLAY_MAX_AGE_MS = 2 * 60 * 60 * 1000; // pending messages older than this are dropped on startup

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

// ---------------------------------------------------------------- logging

function log(...parts) {
  const line = `${new Date().toISOString()} [${process.pid}] ${parts
    .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
    .join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {}
}
process.on('unhandledRejection', (e) => {
  log('unhandledRejection', String(e?.stack ?? e));
  notifyOwner(
    'unhandledRejection',
    `:warning: 机器人出现未处理的错误（已记日志，继续运行）：\`${errText(e).slice(0, 400)}\``,
  );
});
process.on('uncaughtException', (e) => {
  log('uncaughtException', String(e?.stack ?? e));
  notifyOwner(
    'uncaughtException',
    `:warning: 机器人出现未捕获的异常（已记日志，继续运行）：\`${errText(e).slice(0, 400)}\``,
  );
});

// Process-level problems go to the owner's DM, at most once per kind every 10 minutes.
const ownerNotified = new Map();
async function notifyOwner(kind, text) {
  try {
    const client = slackClient; // may still be unset (or in its TDZ) very early at startup
    if (!client) return;
    const now = Date.now();
    if (now - (ownerNotified.get(kind) ?? 0) < 10 * 60 * 1000) return;
    ownerNotified.set(kind, now);
    const { channel } = await client.conversations.open({
      users: CONFIG.owner,
    });
    await client.chat.postMessage({ channel: channel.id, text });
  } catch (e) {
    log('owner notify failed', kind, errText(e));
  }
}

// ---------------------------------------------------------------- persisted state

const sessions = loadJson(STATE_FILE, {});
const saveSessions = () => saveJson(STATE_FILE, sessions);
const pending = loadJson(PENDING_FILE, {}); // "channel:ts" -> { event, queuedAt }
const savePending = () => saveJson(PENDING_FILE, pending);
const WEB_BINDINGS_FILE = path.join(STATE_DIR, 'web-bindings.json');
const webBindings = loadJson(WEB_BINDINGS_FILE, {});
const saveWebBindings = () => saveJson(WEB_BINDINGS_FILE, webBindings);
const dshWeb = createDshWebClient(CONFIG.dshWebUrl);
const router = createRouter({
  dshWeb,
  log,
  stateDir: STATE_DIR,
  llmBaseUrl: CONFIG.routerLlmUrl,
  model: CONFIG.routerModel,
});
const ROUTER_MANUAL_PIN_MS = 10 * 60 * 1000; // a manual /ss pins the session while messages keep coming

// ---------------------------------------------------------------- single instance

function takeOverPreviousInstance() {
  const old = Number(loadJson(PID_FILE, 0));
  if (old && old !== process.pid && process.platform === 'win32') {
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${old}").CommandLine`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const cmd = r.stdout ?? '';
    if (cmd.includes('dsh-slack-bridge') && cmd.includes('app.js')) {
      log('stopping previous bot instance', old);
      spawnSync('taskkill', ['/pid', String(old), '/T', '/F'], {
        windowsHide: true,
      });
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid));
}

// ---------------------------------------------------------------- concurrency

const keyQueues = new Map(); // conversation key -> tail promise (serializes one conversation)
let running = 0;
const waiters = [];
async function acquire() {
  if (running < CONFIG.maxConcurrent) {
    running++;
    return;
  }
  await new Promise((r) => waiters.push(r));
  running++;
}
function release() {
  running--;
  waiters.shift()?.();
}
// Queues are per conversation key: messages for the same key run in order, different keys run
// concurrently. `limited` jobs (the bot's own headless dsh runs, which use this machine's CPU and
// LLM quota) also share CONFIG.maxConcurrent slots; jobs that only wait on the dsh web server do not.
function enqueue(key, job, { limited = true } = {}) {
  const prev = keyQueues.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      if (limited) await acquire();
      try {
        await job();
      } finally {
        if (limited) release();
      }
    });
  keyQueues.set(key, next);
  next.finally(() => {
    if (keyQueues.get(key) === next) keyQueues.delete(key);
  });
}
const isIdle = () => running === 0 && keyQueues.size === 0;

const seen = new Map(); // dedupe Slack redeliveries: "channel:ts" -> time
function firstTime(id) {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 10 * 60 * 1000) seen.delete(k);
  if (seen.has(id)) return false;
  seen.set(id, now);
  return true;
}

// ---------------------------------------------------------------- DSH runner

function childEnv() {
  const env = { ...process.env };
  // The agent must not inherit the bot's Slack credentials.
  for (const k of Object.keys(env))
    if (/^SLACK_.*TOKEN$/i.test(k)) delete env[k];
  return env;
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32')
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
    });
  else child.kill('SIGKILL');
}

function runDsh(prompt, sessionId, cwd) {
  return new Promise((resolve) => {
    const args = [
      CONFIG.dshBin,
      '--profile',
      'headless',
      ...(fs.existsSync(CONFIG.dshPatch) ? ['--patch', CONFIG.dshPatch] : []),
      '--json',
      '--permission-mode',
      CONFIG.permissionMode,
      '--approval-policy',
      'never',
    ];
    if (sessionId) args.push('--session-id', sessionId);
    args.push('-'); // task from stdin: no quoting issues

    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let buf = '';
    let stderr = '';
    let outSession = sessionId ?? null;
    let final = null;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, CONFIG.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        i = buf.indexOf('\n');
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'session' && ev.sessionId) outSession = ev.sessionId;
          if (ev.type === 'final') final = ev;
        } catch {}
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        sessionId: outSession,
        error: `无法启动 dsh：${e.message}`,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (final?.sessionId) outSession = final.sessionId;
      if (timedOut)
        return resolve({
          ok: false,
          sessionId: outSession,
          error: `超时（${CONFIG.timeoutMs / 60000} 分钟）`,
        });
      if (final?.reason?.kind === 'completed')
        return resolve({
          ok: true,
          sessionId: outSession,
          text: final.text ?? '',
        });
      const msg =
        final?.reason?.error?.message ??
        (stderr.trim() || `dsh 退出码 ${code}`);
      resolve({
        ok: false,
        sessionId: outSession,
        error: msg,
        text: final?.text,
      });
    });

    child.stdin.end(prompt, 'utf8');
  });
}

// ---------------------------------------------------------------- Slack helpers

let botUserId = '';

function cleanText(text) {
  return (text ?? '').replaceAll(`<@${botUserId}>`, '@dsh-slack-bridge').trim();
}

function messageText(event) {
  const forwarded = (event.attachments ?? [])
    .filter((a) => a.is_msg_unfurl || a.is_share || a.text)
    .map((a) => {
      const from = [a.author_name, a.ts ? fmtTime(a.ts) : '']
        .filter(Boolean)
        .join('，');
      return `[转发的消息${from ? `（${from}）` : ''}] ${cleanText(a.text) || '（无文字）'}`;
    });
  return [cleanText(event.text), ...forwarded].filter(Boolean).join('\n');
}

const messageFiles = (event) => [
  ...(event.files ?? []),
  ...(event.attachments ?? []).flatMap((a) => a.files ?? []),
];

function fmtTime(ts) {
  const d = new Date(Number(ts) * 1000);
  return d.toLocaleString('zh-CN', { hour12: false }); // system time zone
}

function fmtMessage(m) {
  const who =
    m.user === botUserId || m.bot_id
      ? '你（机器人）'
      : m.user === CONFIG.owner
        ? '主人'
        : `<@${m.user}>`;
  let text = cleanText(m.text);
  if (text.length > 1500) text = `${text.slice(0, 1500)}…`;
  const files = (m.files ?? []).map((f) => `[附件 ${f.name}]`).join(' ');
  return `[${fmtTime(m.ts)}] ${who}: ${text} ${files}`.trim();
}

// Up to `limit` messages before `beforeTs` (in the thread `threadTs` when given), oldest first.
async function recentMessages(client, channel, beforeTs, limit, threadTs) {
  if (threadTs) {
    const r = await client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 50,
    });
    return (r.messages ?? [])
      .filter((m) => m.ts !== beforeTs)
      .slice(-limit)
      .map(fmtMessage);
  }
  const r = await client.conversations.history({
    channel,
    latest: beforeTs,
    inclusive: false,
    limit,
  });
  return (r.messages ?? []).reverse().map(fmtMessage);
}

async function fetchContext(client, event, { inThread, isDM }) {
  try {
    const lines = await recentMessages(
      client,
      event.channel,
      event.ts,
      CONFIG.contextLimit,
      inThread ? event.thread_ts : undefined,
    );
    if (!lines.length) return '';
    return `${inThread ? '这个消息串里之前的消息' : `${isDM ? '私信' : '频道'}里最近的消息（旧→新）`}：\n${lines.join('\n')}`;
  } catch (e) {
    log('context fetch failed', e?.data?.error ?? errText(e));
    return '';
  }
}

function chunks(text, size) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.trim()) out.push(rest);
  return out;
}

async function post(client, channel, threadTs, text) {
  for (const part of chunks(text, CONFIG.chunkSize)) {
    await client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: part,
      unfurl_links: false,
    });
  }
}

// ---------------------------------------------------------------- outbound files
//
// Agents reference local files in Markdown: `![caption](path)` for any file to send, and
// `[label](path)` links that point at images. deliver() uploads those files to Slack (images show
// inline) and removes the references from the text. Paths may be absolute, `file://` URLs, or
// relative to the answering session's working directory; `<...>` destinations are accepted.

const UPLOAD_IMAGE_EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
]);
const MAX_FILE_BYTES = 50 * 1024 * 1024; // largest file uploaded to or downloaded from Slack
const MAX_UPLOADS_PER_MESSAGE = 10;
// ![alt](dest "title") / [label](dest); dest is <...> or a run without spaces/parens.
const MD_FILE_REF =
  /(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+"[^"\n]*")?\s*\)/g;

function resolveLocalFile(dest, baseDir) {
  let p = dest.trim();
  if (p.startsWith('<') && p.endsWith('>')) p = p.slice(1, -1).trim();
  if (/^(https?|data|mailto|slack):/i.test(p)) return null;
  if (/^file:/i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      return null;
    }
  } else {
    p = p.replace(/#L?\d+(-L?\d+)?$/i, '');
    if (/%[0-9a-f]{2}/i.test(p)) {
      try {
        p = decodeURIComponent(p);
      } catch {}
    }
  }
  const abs = path.isAbsolute(p)
    ? path.resolve(p)
    : baseDir
      ? path.resolve(baseDir, p)
      : null;
  if (!abs) return null;
  try {
    const st = fs.statSync(abs);
    return st.isFile() ? { path: abs, size: st.size } : null;
  } catch {
    return null;
  }
}

function extractOutboundFiles(text, baseDir) {
  const files = [];
  const seen = new Set();
  const skipped = [];
  const out = text.replace(MD_FILE_REF, (whole, bang, label, dest) => {
    const isImageRef = bang === '!';
    const file = resolveLocalFile(dest, baseDir);
    if (!file) return whole; // remote URL or missing file: leave the text alone
    const ext = path.extname(file.path).toLowerCase();
    if (!isImageRef && !UPLOAD_IMAGE_EXT.has(ext)) return whole; // ordinary file link: keep as text
    const name = path.basename(file.path);
    if (file.size > MAX_FILE_BYTES) {
      skipped.push(
        `${name}（${Math.round(file.size / 1048576)} MB，超过上限）`,
      );
      return label || name;
    }
    const key = file.path.toLowerCase();
    if (!seen.has(key)) {
      if (files.length >= MAX_UPLOADS_PER_MESSAGE) {
        skipped.push(
          `${name}（一条消息最多 ${MAX_UPLOADS_PER_MESSAGE} 个文件）`,
        );
        return label || name;
      }
      seen.add(key);
      files.push({ path: file.path, name, title: label.trim() || name });
    }
    return isImageRef ? '' : label || name; // the uploaded file itself carries the caption
  });
  return { text: out.replace(/\n{3,}/g, '\n\n').trim(), files, skipped };
}

// Post an agent answer: its text, then the local files it references as Slack file uploads.
async function deliver(client, channel, threadTs, answer, baseDir) {
  const { text, files, skipped } = extractOutboundFiles(answer, baseDir);
  if (text) await post(client, channel, threadTs, text);
  if (files.length) {
    try {
      await client.files.uploadV2({
        channel_id: channel,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        file_uploads: files.map((f) => ({
          file: f.path,
          filename: f.name,
          title: f.title,
        })),
      });
      log('uploaded files', channel, files.map((f) => f.name).join(', '));
    } catch (e) {
      const err = e?.data?.error ?? errText(e);
      log('file upload failed', channel, err);
      await post(
        client,
        channel,
        threadTs,
        `:warning: 文件没能上传（${err}）：${files.map((f) => `\`${f.path}\``).join('、')}`,
      );
    }
  }
  if (skipped.length)
    await post(
      client,
      channel,
      threadTs,
      `:warning: 这些文件没有上传：${skipped.join('、')}`,
    );
  return { files: files.length };
}

async function react(client, method, channel, ts, name) {
  try {
    await client.reactions[method]({ channel, timestamp: ts, name });
  } catch (e) {
    const err = e?.data?.error;
    if (err !== 'already_reacted' && err !== 'no_reaction')
      log(`reactions.${method} failed`, err ?? String(e));
  }
}

// ---------------------------------------------------------------- prompt

function buildPrompt({
  event,
  text,
  mustReply,
  isDM,
  inThread,
  channelName,
  context,
  newSession,
  replayed,
  workdir,
  attachments,
}) {
  const where = isDM ? '私信' : `频道 #${channelName} (${event.channel})`;
  const ownCodeWritable = path
    .resolve(HERE)
    .toLowerCase()
    .startsWith(path.resolve(workdir).toLowerCase());
  const lines = [];
  if (newSession) {
    lines.push(
      `你正在作为 Slack 机器人 dsh-slack-bridge 运行，替主人 <@${CONFIG.owner}> 在 Slack 里工作。`,
      `你运行在主人的 Windows 电脑上（无人值守的 headless 模式），工作目录 ${workdir}，可以读写这个目录、运行命令。`,
      '没有人能实时批准操作或回答追问：需要澄清时，直接在回复里提问，主人会接着回答。',
      '你的最终回答会原样作为 Slack 消息发出，所以：用 Slack mrkdwn（*粗体*、_斜体_、`代码`、```代码块```、<https://链接|文字>），不要用 Markdown 标题（#）和表格；保持简洁，用主人的语言（中文）。',
      '不要在回答里泄露密钥、令牌或密码。',
      '要把图片或文件发给主人时，先把它保存到本机，再在回答里写 ![说明](文件的绝对路径)；机器人会把它作为附件上传到 Slack（图片直接显示），并从文字里去掉这段引用。不要只在文字里写路径。',
      ownCodeWritable
        ? `你自己（这个机器人）的代码在 ${path.join(HERE, 'app.js')}。修改它不会立即生效，也不会打断你：改完后创建空文件 ${RESTART_FLAG}，机器人会在所有消息处理完后自动重启并加载新代码。不要自己结束 node / slack 进程，也不要改 .slack 目录和 run-bot.ps1，除非主人明确要求。改代码前先备份，改完用 node --check 检查语法，并在回复里如实说明改了什么。`
        : `你自己（这个机器人）的代码在 ${path.join(HERE, 'app.js')}，不在这里的可写范围内；主人要改机器人时，请他私信你（私信的工作目录是 ${CONFIG.workdir}）。`,
      '',
    );
  }
  lines.push(
    `[新消息] 来自主人，位置：${where}${inThread ? '（消息串内）' : ''}，时间 ${fmtTime(event.ts)}`,
  );
  if (replayed) {
    lines.push(
      '注意：这条消息在机器人上次重启前没有处理完，现在重新处理。之前可能已经部分执行过，先检查当前状态，避免重复操作。',
    );
  }
  if (!mustReply) {
    lines.push(
      `这条消息没有 @ 你。请根据上下文判断是否需要你回复：如果主人是在和你说话、在提问或请求帮助、在继续和你的对话，或者你的回复明显有价值，就正常回复（需要时也可以动手做事）；如果只是自言自语、闲聊、记录，或者是说给别人的，就只输出 ${NO_REPLY}（单独一行，不要任何别的内容）。`,
    );
  }
  if (context) lines.push('', context);
  lines.push('', '消息内容：', text || '（空消息）');
  if (attachments?.length) lines.push(describeAttachments(attachments));
  return lines.join('\n');
}

// ---------------------------------------------------------------- attachments

const ATTACHMENTS_DIR = path.join(HERE, 'attachments');
const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

const safeFileName = (name) =>
  [...name]
    .map((ch) =>
      ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch) ? '_' : ch,
    )
    .join('')
    .slice(-120) || 'file';

async function downloadAttachment(client, file, event) {
  let info = file;
  if (!info.url_private_download && !info.url_private)
    info = (await client.files.info({ file: file.id })).file;
  const url = info.url_private_download ?? info.url_private;
  if (!url) throw new Error('Slack 没有给出下载地址');
  if (info.size > MAX_FILE_BYTES)
    throw new Error(`文件太大（${Math.round(info.size / 1048576)} MB）`);
  const day = new Date(Number(event.ts) * 1000).toISOString().slice(0, 10);
  const target = path.join(
    ATTACHMENTS_DIR,
    day,
    `${event.ts.replace('.', '_')}-${safeFileName(info.name ?? info.id)}`,
  );
  if (!fs.existsSync(target)) {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    });
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok || type.startsWith('text/html'))
      throw new Error(
        `下载失败（HTTP ${response.status}${type.startsWith('text/html') ? '，可能缺少 files:read 权限' : ''}）`,
      );
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()));
  }
  return {
    name: info.name ?? info.id,
    mimetype: info.mimetype ?? '',
    path: target,
  };
}

async function downloadAttachments(client, event) {
  const results = [];
  for (const file of messageFiles(event)) {
    try {
      results.push(await downloadAttachment(client, file, event));
    } catch (e) {
      log('attachment download failed', file.id, file.name, errText(e));
      results.push({
        name: file.name ?? file.id,
        mimetype: file.mimetype ?? '',
        error: errText(e),
      });
    }
  }
  return results;
}

function describeAttachments(attachments) {
  const lines = attachments.map((a) =>
    a.error
      ? `• ${a.name}：没能下载（${a.error}）`
      : `• ${a.name} → ${a.path}${IMAGE_TYPES.has(a.mimetype) ? '（图片，可以用 read_image 工具直接看）' : ''}`,
  );
  return `附件（已从 Slack 下载到本机）：\n${lines.join('\n')}`;
}

function webPromptContent(text, attachments) {
  const content = [{ type: 'text', text }];
  const listed = [];
  for (const a of attachments) {
    const size = a.path ? fs.statSync(a.path).size : 0;
    if (
      !a.error &&
      IMAGE_TYPES.has(a.mimetype) &&
      size <= MAX_INLINE_IMAGE_BYTES
    ) {
      content.push({
        type: 'image',
        mediaType: a.mimetype,
        data: fs.readFileSync(a.path).toString('base64'),
        name: a.name,
      });
    } else {
      listed.push(a);
    }
  }
  if (listed.length)
    content[0] = {
      type: 'text',
      text: `${text}\n\n${describeAttachments(listed)}`,
    };
  return content;
}

// ---------------------------------------------------------------- app

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

const channelNames = new Map();
async function channelName(client, id) {
  if (!channelNames.has(id)) {
    try {
      const r = await client.conversations.info({ channel: id });
      channelNames.set(id, r.channel?.name ?? id);
    } catch {
      channelNames.set(id, id);
    }
  }
  return channelNames.get(id);
}

async function handle(client, event, meta) {
  const { key, mustReply, isDM, inThread, replyThread, replayed } = meta;
  const text = messageText(event);
  const workdir = workdirFor(event.channel);
  let existing = sessions[key]?.sessionId;
  if (
    existing &&
    path.resolve(sessions[key].workdir ?? CONFIG.workdir) !==
      path.resolve(workdir)
  ) {
    log('workdir changed, starting new session', key, existing, workdir);
    existing = undefined;
  }
  if (
    existing &&
    !inThread &&
    Date.now() - Date.parse(sessions[key].updatedAt ?? 0) > ROLLING_IDLE_MS
  ) {
    log('rotating idle session', key, existing);
    existing = undefined;
  }
  const newSession = !existing;

  if (mustReply) await react(client, 'add', event.channel, event.ts, 'eyes');
  const t0 = Date.now();
  try {
    const chName = isDM ? '' : await channelName(client, event.channel);
    const attachments = await downloadAttachments(client, event);
    const base = {
      event,
      text,
      mustReply,
      isDM,
      inThread,
      channelName: chName,
      replayed,
      workdir,
      attachments,
    };
    const freshPrompt = async () =>
      buildPrompt({
        ...base,
        context: await fetchContext(client, event, { inThread, isDM }),
        newSession: true,
      });

    let res = await runDsh(
      newSession
        ? await freshPrompt()
        : buildPrompt({ ...base, context: '', newSession: false }),
      existing,
      workdir,
    );
    // A session that no longer exists, or that another DSH process (e.g. the web server) holds open
    // for writing, cannot be resumed: continue in a fresh session seeded with recent Slack context.
    const unusable =
      /already owned by an active write handle|unknown session|session .*not found|no such session/i;
    if (!res.ok && existing && unusable.test(res.error ?? '')) {
      log(
        'session unusable, starting fresh',
        key,
        existing,
        String(res.error).slice(0, 120),
      );
      delete sessions[key];
      res = await runDsh(await freshPrompt(), undefined, workdir);
    }
    if (res.sessionId) {
      sessions[key] = {
        sessionId: res.sessionId,
        workdir,
        updatedAt: new Date().toISOString(),
      };
      saveSessions();
    }

    const secs = Math.round((Date.now() - t0) / 1000);
    if (!res.ok) {
      log('agent error', key, `${secs}s`, res.error);
      // Reported even for messages the agent was only judging (no @mention): a failure is news.
      await post(
        client,
        event.channel,
        replyThread,
        describeTurnError({
          kind: 'error',
          error: { message: String(res.error) },
        }),
      );
      return;
    }
    const answer = (res.text ?? '').trim();
    if (!answer || answer === NO_REPLY || /^NO_REPLY\W*$/.test(answer)) {
      log('no reply', key, `${secs}s`, mustReply ? '(mustReply)' : '');
      return;
    }
    const sent = await deliver(
      client,
      event.channel,
      replyThread,
      answer.replace(/\n?NO_REPLY\s*$/, ''),
      workdir,
    );
    log(
      'replied',
      key,
      `${secs}s`,
      `${answer.length} chars`,
      sent.files ? `${sent.files} files` : '',
    );
  } catch (e) {
    log('handle failed', key, String(e?.stack ?? e));
    await post(
      client,
      event.channel,
      replyThread,
      `:warning: 机器人内部错误：\`${errText(e).slice(0, 500)}\``,
    ).catch(() => {});
  } finally {
    if (mustReply)
      await react(client, 'remove', event.channel, event.ts, 'eyes');
  }
}

// ---------------------------------------------------------------- dsh web sessions (/ls, /ss)

const shortId = (sessionId) => sessionId.replace(/^session-/, '').slice(0, 8);
// Marks a Slack message inside a web session prompt; `/ss move` finds a queued prompt by it.
const slackStamp = (ts) => `[来自 Slack，${fmtTime(ts)}]`;

function bindChannel(channel, sessionId, title = '') {
  webBindings[channel] = { sessionId, title };
  saveWebBindings();
  return webBindings[channel];
}

// ---------------------------------------------------------------- async delivery to web sessions
//
// A Slack message is *submitted* to its dsh web session and then forgotten by the dispatcher: a
// running session gets it as a steer (seen at its next step), an idle one starts a turn. Replies
// are forwarded by one background watcher per session that waits for the session to stop and
// posts its newest answer, so no Slack message ever waits behind another one in the bridge.
// Watchers persist in state/watchers.json and resume after a restart.

const WATCHERS_FILE = path.join(STATE_DIR, 'watchers.json');
const watcherState = loadJson(WATCHERS_FILE, {}); // sessionId -> { cursor, title, waiting: [{ channel, ts, thread, isNew, hint }] }
const saveWatchers = () => saveJson(WATCHERS_FILE, watcherState);
const watcherLoops = new Map(); // sessionId -> running loop promise
let slackClient = null; // set at startup; watchers post through it

async function submitToWeb(
  client,
  event,
  { key, replyThread, binding, route },
) {
  slackClient ??= client;
  await react(client, 'add', event.channel, event.ts, 'eyes');
  const sid = binding.sessionId;
  try {
    // The note goes last: in a long session, text right before the answer is followed far more
    // reliably than a bracketed prefix, which reads like metadata.
    const prompt = `${slackStamp(event.ts)} ${messageText(event) || '（空消息）'}${CONFIG.promptNote ? `\n\n（${CONFIG.promptNote}）` : ''}`;
    const attachments = await downloadAttachments(client, event);
    const before = await dshWeb.sessionState(sid);
    watcherState[sid] ??= {
      cursor: null,
      title: binding.title ?? '',
      waiting: [],
    };
    const w = watcherState[sid];
    // The cursor marks where this batch of answers starts; keep an older one while replies are pending.
    if (w.cursor == null || w.waiting.length === 0) w.cursor = before.cursor;
    const mode = await dshWeb.submit(
      sid,
      webPromptContent(prompt, attachments),
    );
    w.title = binding.title || w.title;
    w.waiting.push({
      channel: event.channel,
      ts: event.ts,
      thread: replyThread ?? null,
      isNew: Boolean(route?.isNew),
      hint: route?.hint ?? '',
    });
    saveWatchers();
    log(
      'web submitted',
      key,
      shortId(sid),
      mode,
      `waiting=${w.waiting.length}`,
      before.pendingInput?.length
        ? `pendingInput=${before.pendingInput.join(',')}`
        : '',
    );
    const title =
      w.title || (await sessionTitle(sid)) || `会话 ${shortId(sid)}`;
    if (before.pendingInput?.length) {
      // A session blocked on an approval/question will not read the message until someone answers it.
      await post(
        client,
        event.channel,
        replyThread,
        `:raised_hand: _→【${title}】在等审批或回答，这条要等处理完才会被看到。要先处理就去 dsh 网页；如果不是发给它的，用 \`/ls\` 查看、\`/ss move <序号>\` 改发。_`,
      );
    } else if (mode === 'steer') {
      // The session is busy with an earlier task: say the message got through instead of going quiet.
      await post(
        client,
        event.channel,
        replyThread,
        `_→【${title}】正在处理上一件事，这条已经插进去了，做完一起回复。_`,
      );
    }
    startWatcher(sid);
  } catch (e) {
    log('web submit failed', key, shortId(sid), errText(e));
    await react(client, 'remove', event.channel, event.ts, 'eyes');
    await post(
      client,
      event.channel,
      replyThread,
      `:warning: 没能发给 dsh 会话：${errText(e).slice(0, 1500)}`,
    ).catch(() => {});
  }
}

// `/ss move <n>`: re-deliver the last auto-routed DM message to another session and learn from it.
// The message is withdrawn from the old session's pending queue when it has not been read yet.
async function moveLastMessage(channel, target) {
  const last = router.lastRoute(channel);
  if (!last?.ts || !last.text)
    return '没有可以改发的消息（只能改发最近一条自动分配的消息）。';
  if (last.sessionId === target.sessionId)
    return `那条消息本来就在「${target.title}」里。`;
  const fromId = last.sessionId;
  const fromTitle = last.title || shortId(fromId);
  const withdrawn = await dshWeb
    .withdrawQueued(fromId, slackStamp(last.ts))
    .catch((e) => {
      log('move: withdraw failed', shortId(fromId), errText(e));
      return false;
    });
  // Stop waiting for an answer to it in the old session.
  const ow = watcherState[fromId];
  if (ow?.waiting) {
    ow.waiting = ow.waiting.filter(
      (x) => !(x.channel === channel && x.ts === last.ts),
    );
    saveWatchers();
  }
  const binding = bindChannel(channel, target.sessionId, target.title);
  router.recordCorrection(
    last.text,
    fromTitle,
    target.title || target.sessionId,
  );
  router.noteManual(channel, target.sessionId, target.title);
  const event = {
    channel,
    ts: last.ts,
    text: last.text,
    user: CONFIG.owner,
    channel_type: 'im',
  };
  await submitToWeb(slackClient, event, {
    key: channel,
    replyThread: undefined,
    binding,
  });
  log(
    'moved message',
    channel,
    shortId(fromId),
    '->',
    shortId(target.sessionId),
    withdrawn ? 'withdrawn' : 'not withdrawn',
  );
  return `已把「${last.text.slice(0, 40)}」改发到「${target.title}」，${withdrawn ? '并从「' + fromTitle + '」的待处理队列里撤回了' : '「' + fromTitle + '」可能已经读到它了'}。这次纠正会记下来；接下来 10 分钟消息会固定发到这里。`;
}

function startWatcher(sid) {
  if (watcherLoops.has(sid)) return;
  const loop = watchSession(sid)
    .catch((e) => {
      log('watcher crashed', shortId(sid), String(e?.stack ?? e));
      notifyOwner(
        `watcher:${sid}`,
        `:warning: 转发「${watcherState[sid]?.title || shortId(sid)}」回复的监视器出错了，15 秒后重试：${errText(e).slice(0, 300)}`,
      );
    })
    .finally(() => {
      watcherLoops.delete(sid);
      if (watcherState[sid]?.waiting?.length)
        setTimeout(() => startWatcher(sid), 15000); // retry later
    });
  watcherLoops.set(sid, loop);
}

// Readable explanation of a failed turn, with a next step for the errors we have met.
function describeTurnError(reason) {
  const msg = String(
    reason?.error?.message ?? reason?.message ?? reason?.kind ?? '未知原因',
  );
  let tip = '';
  if (
    /exceeds the [\d.]+ ?MiB limit|context.*(too long|length)|maximum context/i.test(
      msg,
    )
  )
    tip =
      '会话太长了：在 dsh 网页上压缩这个会话，或者用 `/ss new` 开个新会话继续。';
  else if (
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timed out|socket hang up/i.test(
      msg,
    )
  )
    tip =
      '模型服务（copilot-api → GitHub Copilot）暂时连不上，多半是网络抖动，过一会儿发“重试”。';
  else if (/\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(msg))
    tip = '模型服务鉴权失败，可能需要重新登录 copilot-api。';
  else if (/\b429\b|rate limit|quota/i.test(msg))
    tip = '触发了限流或额度上限，稍后再试。';
  else if (
    reason?.kind === 'cancelled' ||
    reason?.kind === 'canceled' ||
    reason?.kind === 'aborted'
  )
    tip = '这一轮被中止了。';
  return `:x: 这一轮出错了（${reason?.kind ?? 'error'}）：\`${msg.slice(0, 400)}\`${tip ? `\n_${tip}_` : ''}`;
}

async function watchSession(sid) {
  let notifiedInput = null;
  let failures = 0;
  while (watcherState[sid]?.waiting?.length) {
    const w = watcherState[sid];
    const tell = (text) =>
      post(
        slackClient,
        w.waiting[0].channel,
        w.waiting[0].thread ?? undefined,
        text,
      ).catch(() => {});
    let res;
    try {
      res = await dshWeb.waitOnce(sid, w.cursor, 25000);
    } catch (e) {
      failures++;
      log('watcher wait failed', shortId(sid), errText(e));
      if (failures === 3) {
        // Say it once per outage, in the conversation that is waiting.
        await tell(
          `:warning: 暂时连不上 dsh 网页服务，没法取「${w.title || shortId(sid)}」的回复：\`${errText(e).slice(0, 300)}\`\n_恢复后会自动继续转发。_`,
        );
      }
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    if (failures >= 3)
      await tell(
        `:white_check_mark: _dsh 网页服务已恢复，继续等「${w.title || shortId(sid)}」的回复。_`,
      );
    failures = 0;
    if (res.reason === 'timeout') continue;
    if (res.reason === 'input-required') {
      if (notifiedInput !== res.cursor) {
        notifiedInput = res.cursor;
        await tell(
          `:raised_hand: *【${w.title || shortId(sid)}】* 在等审批或回答，请到 dsh 网页上处理，处理完我会接着转发结果。`,
        );
      }
      await new Promise((r) => setTimeout(r, 20000));
      continue;
    }
    // idle: the session stopped; forward its newest answer (and any failed turns) to the waiters.
    const fromCursor = w.cursor;
    const batch = w.waiting.splice(0); // messages answered by this stop
    w.cursor = res.cursor;
    saveWatchers();
    let failed = [];
    try {
      failed = (await dshWeb.turnEnds(sid, fromCursor, res.cursor)).filter(
        (e) => e.reason?.kind && e.reason.kind !== 'completed',
      );
    } catch (e) {
      log('turn status lookup failed', shortId(sid), errText(e));
    }
    await replyFromSession(sid, batch, res.text, failed);
  }
  delete watcherState[sid];
  saveWatchers();
}

async function replyFromSession(sid, batch, text, failed = []) {
  const title =
    (await sessionTitle(sid)) ||
    watcherState[sid]?.title ||
    `新会话 ${shortId(sid)}`;
  for (const [channel, items] of Object.entries(
    Object.groupBy(batch, (b) => b.channel),
  )) {
    const first = items[0];
    if (
      webBindings[channel]?.sessionId === sid &&
      webBindings[channel].title !== title
    ) {
      webBindings[channel].title = title;
      saveWebBindings();
    }
    // Failed turns are always reported; a later successful answer still follows them.
    const errors = failed.map((f) => describeTurnError(f.reason));
    if (failed.length)
      log(
        'turn errors',
        shortId(sid),
        failed
          .map(
            (f) =>
              `${f.reason.kind}: ${String(f.reason.error?.message ?? '').slice(0, 80)}`,
          )
          .join(' | '),
      );
    let answer =
      [...errors, text].filter(Boolean).join('\n\n') ||
      '（这一轮没有文字回答）';
    answer = `*【${title}】*${items.some((i) => i.isNew) ? ' :new:' : ''}\n${answer}`;
    const hint = items.map((i) => i.hint).filter(Boolean)[0];
    if (hint) answer += `\n\n_${hint}_`;
    try {
      const cwd = await dshWeb.sessionCwd(sid).catch(() => undefined);
      const sent = await deliver(
        slackClient,
        channel,
        first.thread ?? undefined,
        answer,
        cwd,
      );
      log(
        'web replied',
        channel,
        shortId(sid),
        `answers ${items.length} msg`,
        `${answer.length} chars`,
        sent.files ? `${sent.files} files` : '',
      );
    } catch (e) {
      log('web reply failed', channel, shortId(sid), errText(e));
    }
    for (const item of items)
      await react(slackClient, 'remove', item.channel, item.ts, 'eyes');
  }
}

async function sessionTitle(sessionId) {
  try {
    const items = await dshWeb.listSessions(await dshWeb.defaultWorkspace());
    return items.find((item) => item.sessionId === sessionId)?.title ?? '';
  } catch {
    return '';
  }
}

// Create a session in the web "默认工作区" with a permission preset (null keeps the web default).
async function createWebSession(preset = 'danger-full-access') {
  const workspace = await dshWeb.defaultWorkspace();
  const sessionId = await dshWeb.createSession(workspace);
  let permissionNote = '权限：网页默认预设。';
  if (preset) {
    try {
      await dshWeb.setPermissionPreset(sessionId, preset);
      const effective = await dshWeb.permissionPreset(sessionId);
      permissionNote =
        effective === 'danger-full-access'
          ? ':unlock: 权限：`danger-full-access`（全部权限：不受沙箱限制，执行任何操作都不需要审批）。'
          : `权限：\`${effective ?? preset}\`。`;
    } catch (e) {
      permissionNote = `:warning: 会话已建好，但没能切换到 \`${preset}\`：${errText(e).slice(0, 300)}。现在是网页默认权限。`;
    }
  }
  log(
    'web created',
    sessionId,
    workspace.workspaceId,
    preset ?? 'default-preset',
  );
  return { sessionId, permissionNote };
}

async function recentDmContext(client, event) {
  try {
    return (await recentMessages(client, event.channel, event.ts, 6))
      .map((line) => clip(line, 220))
      .join('\n');
  } catch {
    return '';
  }
}

// Decide which web session a top-level DM goes to (fast paths first, then the LLM router).
async function routeDm(client, event) {
  const channel = event.channel;
  const current = webBindings[channel];
  const last = router.lastRoute(channel);
  const now = Date.now();
  let decision;
  if (
    current &&
    last &&
    last.sessionId === current.sessionId &&
    !last.auto &&
    now - last.at < ROUTER_MANUAL_PIN_MS
  ) {
    decision = {
      action: 'route',
      sessionId: current.sessionId,
      title: current.title,
      confidence: 1,
      reason: '手动切换后',
      via: 'manual',
    };
  } else {
    const workspace = await dshWeb.defaultWorkspace();
    decision = await router.decide({
      workspace,
      text: messageText(event),
      recent: await recentDmContext(client, event),
      currentId: current?.sessionId,
    });
  }

  const isNew = decision.action === 'new';
  const binding = isNew
    ? bindChannel(
        channel,
        (await createWebSession('danger-full-access')).sessionId,
      )
    : bindChannel(channel, decision.sessionId, decision.title ?? '');
  router.noteRouted(channel, {
    sessionId: binding.sessionId,
    title: binding.title,
    auto: decision.via !== 'manual',
    text: messageText(event).slice(0, 300),
    ts: event.ts, // lets `/ss move` find and re-deliver this message
  });

  const switched = !current || current.sessionId !== binding.sessionId;
  const doubtful =
    decision.via === 'fallback' ||
    (decision.via === 'llm' && decision.confidence < 0.6);
  let hint = '';
  if (decision.via === 'fallback')
    hint = `路由模型暂时不可用，${isNew ? '开了新会话' : '沿用了当前会话'}。发错了的话用 \`/ls\` 查看、\`/ss move <序号>\` 改发。`;
  else if (isNew)
    hint =
      '这是自动新开的会话（全部权限）。如果其实属于已有的会话，用 `/ls` 查看、`/ss move <序号>` 改发过去。';
  else if (switched || doubtful)
    hint = `自动转到了这个会话（${decision.reason}）。发错了的话用 \`/ls\` 查看、\`/ss move <序号>\` 改发。`;
  log(
    'routed',
    channel,
    decision.via,
    decision.action,
    shortId(binding.sessionId),
    JSON.stringify(binding.title),
    `conf=${decision.confidence}`,
    decision.ms ? `${decision.ms}ms` : '',
    JSON.stringify(decision.reason),
  );
  return { binding, route: { isNew, hint } };
}

async function listCommand(channel) {
  const workspace = await dshWeb.defaultWorkspace();
  const items = await dshWeb.listSessions(workspace);
  if (!items.length)
    return '「默认工作区」里还没有会话。用 `/ss new` 新建一个。';
  const current = webBindings[channel]?.sessionId;
  const lines = items.slice(0, 25).map((item, i) => {
    const flags = [
      item.pinned ? ':pushpin:' : '',
      item.sessionId === current ? ':point_left: 当前' : '',
      item.running ? ':runner: 运行中' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return `${i + 1}. \`${shortId(item.sessionId)}\` ${item.title || (item.blank ? '（空会话）' : '（无标题）')} · ${fmtTime(item.updatedAt / 1000)} ${flags}`.trim();
  });
  const more =
    items.length > 25 ? `\n…还有 ${items.length - 25} 个更早的会话` : '';
  const mode = router.isAuto(channel)
    ? '自动分配：*开*（私信消息会自动发到最相关的会话，必要时新开）'
    : '自动分配：*关*（`/ss auto` 打开）';
  return `*dsh「默认工作区」*（共 ${items.length} 个，新→旧）\n${lines.join('\n')}${more}\n\n${mode}\n用 \`/ss <序号或 id>\` 切换，\`/ss move <序号>\` 把上一条消息改发到那个会话，\`/ss new\` 新建（全部权限，\`/ss new safe\` 用默认权限），\`/ss off\` 退出并关闭自动分配。`;
}

async function switchCommand(channel, arg) {
  const current = webBindings[channel];
  const auto = router.isAuto(channel);
  if (!arg) {
    const where = current
      ? `当前接的是 \`${shortId(current.sessionId)}\` ${current.title}。`
      : '当前没有接 dsh 网页会话。';
    return `${where}\n自动分配：${auto ? '*开*（私信会自动发到最相关的会话）' : '*关*'}。\`/ss auto\` 打开，\`/ss off\` 关闭并回到机器人自己的会话，\`/ls\` 查看会话。`;
  }
  if (/^(auto|自动|on)$/i.test(arg)) {
    router.setAuto(channel, true);
    return '已打开自动分配：私信里的消息会先判断意图，发到最相关的 dsh 会话，没有相关的就新开一个。回复开头会标出是哪个会话。';
  }
  if (/^(off|exit|quit|退出|关闭)$/i.test(arg)) {
    delete webBindings[channel];
    saveWebBindings();
    router.setAuto(channel, false);
    return `${current ? `已退出 \`${shortId(current.sessionId)}\`，` : ''}已关闭自动分配，回到机器人自己的会话。\`/ss auto\` 可以重新打开。`;
  }
  const newMatch = arg.match(/^(?:new|新建|新会话)(?:\s+(\S+))?$/i);
  if (newMatch) {
    // `/ss new` opens with full access (danger-full-access: no sandbox, never asks for approval);
    // `/ss new safe` keeps the web default preset; `/ss new <preset>` picks any configured preset.
    const option = (newMatch[1] ?? '').toLowerCase();
    const preset =
      !option || /^(full|all|全部|全权)$/.test(option)
        ? 'danger-full-access'
        : /^(safe|default|默认)$/.test(option)
          ? null
          : option;
    const { sessionId, permissionNote } = await createWebSession(preset);
    bindChannel(channel, sessionId);
    router.noteManual(channel, sessionId, '');
    return `已在「默认工作区」新建会话 \`${shortId(sessionId)}\` 并切换过去。\n${permissionNote}\n之后这里的消息（消息串里的除外）会发进这个 dsh 网页会话，网页上能实时看到，回答会发回这里。${auto ? '接下来 10 分钟内会固定发到这里，之后恢复自动分配。' : ''}`;
  }
  const workspace = await dshWeb.defaultWorkspace();
  const items = await dshWeb.listSessions(workspace);
  // `/ss move <n>` (or `/ss <n> move`): re-deliver the last auto-routed message to session n.
  const moveMatch =
    arg.match(/^(?:move|改发|mv)\s+(.+)$/i) ??
    arg.match(/^(.+?)\s+(?:move|改发|mv)$/i);
  const move = Boolean(moveMatch);
  if (moveMatch) arg = moveMatch[1].trim();
  const needle = arg.replace(/^session-/, '').toLowerCase();
  const byIndex = /^\d{1,3}$/.test(arg) ? items[Number(arg) - 1] : undefined;
  const matches = byIndex
    ? [byIndex]
    : items.filter((item) =>
        item.sessionId
          .replace(/^session-/, '')
          .toLowerCase()
          .startsWith(needle),
      );
  if (matches.length === 0)
    return `「默认工作区」里找不到 \`${arg}\`，用 \`/ls\` 看一下可选的会话。`;
  if (matches.length > 1)
    return `\`${arg}\` 匹配到 ${matches.length} 个会话，请多写几位 id。`;
  const [target] = matches;
  if (move) return moveLastMessage(channel, target);
  bindChannel(channel, target.sessionId, target.title);
  router.noteManual(channel, target.sessionId, target.title);
  log('web bound', channel, target.sessionId);
  return `已切换到 \`${shortId(target.sessionId)}\` ${target.title}\n之后这里的消息（消息串里的除外）会发进这个 dsh 网页会话，网页上能实时看到，回答会发回这里。${auto ? '接下来 10 分钟内会固定发到这里，之后恢复自动分配。如果是上一条发错了会话，用 `/ss move <序号>` 把它改发过去（会记下这次纠正）。' : '`/ss off` 退出。'}`;
}

async function runCommand(name, arg, channel) {
  try {
    return name === 'ls'
      ? await listCommand(channel)
      : await switchCommand(channel, arg.trim());
  } catch (e) {
    log('command failed', name, errText(e));
    return `:warning: ${errText(e).slice(0, 1500)}`;
  }
}

const COMMAND_TEXT = /^\/(ls|ss)(?:\s+([\s\S]*))?$/i;

for (const name of ['ls', 'ss']) {
  app.command(`/${name}`, async ({ command, ack, respond }) => {
    await ack();
    if (command.user_id !== CONFIG.owner) {
      await respond({
        response_type: 'ephemeral',
        text: '只有机器人的主人可以用这个命令。',
      });
      return;
    }
    log(
      'command',
      `/${name}`,
      command.channel_id,
      JSON.stringify(command.text ?? ''),
    );
    await respond({
      response_type: 'ephemeral',
      text: await runCommand(name, command.text ?? '', command.channel_id),
    });
  });
}

let restarting = false;

function dispatch(client, event, { replayed = false } = {}) {
  const id = `${event.channel}:${event.ts}`;
  const isDM = event.channel_type === 'im';
  const inThread = Boolean(event.thread_ts && event.thread_ts !== event.ts);
  const mentioned = Boolean(
    botUserId && event.text?.includes(`<@${botUserId}>`),
  );
  const mustReply = isDM || mentioned;

  // Top level (channel or DM): one rolling conversation, replies inline. Inside a thread: one session per thread.
  const key = inThread
    ? `${event.channel}:${event.thread_ts}`
    : `${event.channel}`;
  const replyThread = inThread ? event.thread_ts : undefined;

  pending[id] = { event, queuedAt: pending[id]?.queuedAt ?? Date.now() };
  savePending();
  if (restarting) {
    log('deferred until restart', key);
    return;
  }

  log(
    replayed ? 'replaying' : 'queued',
    key,
    mustReply ? 'mustReply' : 'judge',
    JSON.stringify(messageText(event).slice(0, 80)),
  );
  const finish = () => {
    delete pending[id];
    savePending();
  };
  // Run `job` on queue `queueKey`; the message leaves pending.json once the job is done.
  const run = (queueKey, job, options) =>
    enqueue(
      queueKey,
      async () => {
        try {
          await job();
        } finally {
          finish();
        }
      },
      options,
    );
  const handleHere = () =>
    run(key, () =>
      handle(client, event, {
        key,
        mustReply,
        isDM,
        inThread,
        replyThread,
        replayed,
      }),
    );

  // Top-level DMs with auto routing: decide the target session first (in order, per DM), then
  // submit. Routing failure falls back to the bot's own session, on its own (limited) queue.
  if (isDM && !inThread && router.isAuto(event.channel)) {
    enqueue(
      `route:${event.channel}`,
      async () => {
        let routed;
        try {
          routed = await routeDm(client, event);
        } catch (e) {
          log('routing failed; using the bot session', key, errText(e));
          handleHere();
          return;
        }
        try {
          await submitToWeb(client, event, {
            key,
            replyThread,
            binding: routed.binding,
            route: routed.route,
          });
        } finally {
          finish();
        }
      },
      { limited: false },
    );
    return;
  }

  // A channel or DM bound to a web session: asynchronous delivery, in order per conversation.
  const binding = inThread ? undefined : webBindings[event.channel];
  if (binding)
    run(
      `submit:${event.channel}`,
      () => submitToWeb(client, event, { key, replyThread, binding }),
      { limited: false },
    );
  else handleHere();
}

app.event('message', async ({ event, client }) => {
  if (
    event.subtype &&
    !['file_share', 'thread_broadcast'].includes(event.subtype)
  )
    return;
  if (event.bot_id || !event.user || event.user === botUserId) return;
  if (event.user !== CONFIG.owner) {
    log('ignored non-owner message', event.user, event.channel);
    return;
  }
  if (!firstTime(`${event.channel}:${event.ts}`)) return;

  const inThread = Boolean(event.thread_ts && event.thread_ts !== event.ts);
  const hookName = hookForMessage(event, inThread);
  if (hookName) {
    log(
      'hook message',
      hookName,
      event.channel,
      JSON.stringify(cleanText(event.text).slice(0, 80)),
    );
    forwardToHook(hookName, {
      type: inThread ? 'message' : 'command',
      text: cleanText(event.text),
      channel: event.channel,
      ts: event.ts,
      thread_ts: event.thread_ts,
      user: event.user,
    }).catch((e) => {
      log('hook failed', hookName, errText(e));
      client.chat
        .postMessage({
          channel: event.channel,
          thread_ts: inThread ? event.thread_ts : event.ts,
          text: `:warning: ${hookName} 没有响应：${errText(e).slice(0, 300)}`,
        })
        .catch(() => {});
    });
    return;
  }
  const commandText = cleanText(event.text).match(COMMAND_TEXT);
  if (commandText) {
    log('command (text)', commandText[1], event.channel);
    const reply = await runCommand(
      commandText[1].toLowerCase(),
      commandText[2] ?? '',
      event.channel,
    );
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: inThread ? event.thread_ts : undefined,
      text: reply,
    });
    return;
  }
  if (!inThread && RESET_WORDS.has(cleanText(event.text).toLowerCase())) {
    if (event.channel_type === 'im' && router.isAuto(event.channel)) {
      // With auto routing, "新会话" in a DM means: open a new web session now (same as /ss new).
      const reply = await runCommand('ss', 'new', event.channel);
      await client.chat.postMessage({ channel: event.channel, text: reply });
      log('dm reset -> /ss new', event.channel);
      return;
    }
    delete sessions[event.channel];
    saveSessions();
    await client.chat.postMessage({
      channel: event.channel,
      text: '好的，已开始新会话。',
    });
    log('session reset', event.channel);
    return;
  }

  dispatch(client, event);
});

app.action(/^hook:[\w-]+:/, async ({ ack, body, action }) => {
  await ack();
  const name = action.action_id.split(':')[1];
  if (body.user?.id !== CONFIG.owner || !hooks[name]) return;
  log('hook action', name, action.action_id);
  forwardToHook(name, {
    type: 'action',
    action_id: action.action_id,
    value: action.value ?? action.selected_option?.value,
    user: body.user.id,
    channel: body.channel?.id ?? body.container?.channel_id,
    message_ts: body.message?.ts ?? body.container?.message_ts,
    thread_ts: body.message?.thread_ts ?? body.container?.thread_ts,
  }).catch((e) => log('hook action failed', name, errText(e)));
});

app.error(async (e) => {
  log('bolt error', String(e?.stack ?? e));
  notifyOwner(
    'bolt',
    `:warning: 机器人处理 Slack 事件时出错（已记日志）：\`${errText(e).slice(0, 400)}\``,
  );
});

// ---------------------------------------------------------------- external hooks
//
// Local apps (e.g. the holdem-ai poker game) take over their own Slack traffic: owner messages in
// threads they registered, top-level owner messages matching their trigger regex, and Block Kit
// actions whose action_id starts with `hook:<name>:`. They register through the local API
// (POST /hook {name, url, trigger?, start?: {cmd, args, cwd}, addThread?: "channel:ts", remove?}),
// kept in state/hooks.json; payloads are POSTed to `url` with the same x-bridge-token header.
// If the app is down and registered a start command, the bot starts it and retries for 10 s.

const HOOKS_FILE = path.join(STATE_DIR, 'hooks.json');
const hooks = loadJson(HOOKS_FILE, {});
const saveHooks = () => saveJson(HOOKS_FILE, hooks);
const MAX_HOOK_THREADS = 50;

function hookForMessage(event, inThread) {
  for (const [name, h] of Object.entries(hooks)) {
    if (inThread) {
      if (h.threads?.includes(`${event.channel}:${event.thread_ts}`))
        return name;
    } else if (h.trigger) {
      try {
        if (new RegExp(h.trigger, 'i').test(cleanText(event.text))) return name;
      } catch {}
    }
  }
  return null;
}

async function postToHook(h, payload) {
  const res = await fetch(h.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-token': httpToken,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function forwardToHook(name, payload) {
  const h = hooks[name];
  try {
    await postToHook(h, payload);
  } catch (e) {
    if (!h.start?.cmd) throw e;
    log('hook unreachable; starting it', name, errText(e));
    const child = spawn(h.start.cmd, h.start.args ?? [], {
      cwd: h.start.cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (err) => log('hook start failed', name, errText(err)));
    child.unref();
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        await postToHook(h, payload);
        return;
      } catch {}
    }
    throw e;
  }
}

function registerHook(body) {
  const name = String(body.name ?? '');
  if (!/^[\w-]{1,32}$/.test(name)) return { ok: false, error: 'invalid_name' };
  if (body.remove) {
    delete hooks[name];
    saveHooks();
    return { ok: true };
  }
  const h = { ...(hooks[name] ?? {}), threads: hooks[name]?.threads ?? [] };
  if (body.url !== undefined) {
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(String(body.url)))
      return { ok: false, error: 'url_must_be_loopback' };
    h.url = String(body.url);
  }
  if (body.trigger !== undefined)
    h.trigger = body.trigger ? String(body.trigger) : undefined;
  if (body.start !== undefined) h.start = body.start ?? undefined;
  if (body.addThread)
    h.threads = [
      ...h.threads.filter((t) => t !== body.addThread),
      String(body.addThread),
    ].slice(-MAX_HOOK_THREADS);
  if (!h.url) return { ok: false, error: 'url_required' };
  hooks[name] = h;
  saveHooks();
  log('hook registered', name, h.url, `threads=${h.threads.length}`);
  return {
    ok: true,
    hook: { name, url: h.url, trigger: h.trigger, threads: h.threads.length },
  };
}

// ---------------------------------------------------------------- local Slack API for sessions
//
// DSH sessions (including sandboxed ones such as the daily Gmail digest) send and read Slack
// through this loopback endpoint instead of the Slack CLI: the CLI writes its debug log under
// ~/.slack, which Windows sandboxed subprocesses cannot write (additionalWritableRoots does not
// apply to subprocesses), so every CLI call there stopped for an approval. Sessions never see
// the bot token. POST /api {method, params} with header x-bridge-token (state/http-token; a custom
// header also keeps browser pages from calling it cross-origin).

const HTTP_PORT = Number(process.env.DSH_BOT_HTTP_PORT ?? 3091);
const HTTP_TOKEN_FILE = path.join(STATE_DIR, 'http-token');
const httpToken = (() => {
  try {
    const t = fs.readFileSync(HTTP_TOKEN_FILE, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(HTTP_TOKEN_FILE, t);
  return t;
})();

function startLocalApi(client) {
  const reply = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const given = String(req.headers['x-bridge-token'] ?? '');
    if (
      given.length !== httpToken.length ||
      !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(httpToken))
    ) {
      return reply(res, 401, { ok: false, error: 'bad_bridge_token' });
    }
    if (req.method === 'GET' && req.url === '/health')
      return reply(res, 200, { ok: true });
    if (req.method !== 'POST' || (req.url !== '/api' && req.url !== '/hook'))
      return reply(res, 404, { ok: false, error: 'not_found' });
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return reply(res, 400, { ok: false, error: 'invalid_json' });
      }
      if (req.url === '/hook') return reply(res, 200, registerHook(body));
      const method = String(body.method ?? '');
      if (!/^[a-z]+(\.[a-zA-Z]+)+$/.test(method))
        return reply(res, 400, { ok: false, error: 'invalid_method' });
      try {
        const result = await client.apiCall(method, body.params ?? {});
        log('local api', method, body.params?.channel ?? '');
        reply(res, 200, result);
      } catch (e) {
        log('local api failed', method, e?.data?.error ?? errText(e));
        reply(res, 200, e?.data ?? { ok: false, error: errText(e) });
      }
    });
  });
  server.on('error', (e) => {
    log('local api server error', errText(e));
    notifyOwner(
      'local-api',
      `:warning: 机器人的本机 Slack 接口（127.0.0.1:${HTTP_PORT}）没能启动：\`${errText(e).slice(0, 300)}\`。会话里的 slack-channel 脚本会退回用 Slack CLI。`,
    );
  });
  server.listen(HTTP_PORT, '127.0.0.1', () =>
    log(`local Slack API listening on http://127.0.0.1:${HTTP_PORT}`),
  );
}

// Restart on request once idle; run-bot.ps1 restarts `slack run` when it exits.
setInterval(() => {
  if (restarting || !fs.existsSync(RESTART_FLAG) || !isIdle()) return;
  restarting = true;
  fs.rmSync(RESTART_FLAG, { force: true });
  log('restart requested; exiting while idle');
  setTimeout(() => process.exit(0), 500);
}, 5000);

(async () => {
  takeOverPreviousInstance();
  if (!fs.existsSync(CONFIG.dshBin))
    log('WARNING: dsh entry not found at', CONFIG.dshBin);
  const auth = await app.client.auth.test({
    token: process.env.SLACK_BOT_TOKEN,
  });
  botUserId = auth.user_id;
  await app.start();
  log(
    `dsh-slack-bridge running as ${auth.user} (${botUserId}) in ${auth.team}; owner=${CONFIG.owner} workdir=${CONFIG.workdir} channelWorkdirs=${JSON.stringify(CONFIG.channelWorkdirs)} mode=${CONFIG.permissionMode}`,
  );

  // Resume forwarding answers for messages submitted before the last exit.
  slackClient = app.client;
  startLocalApi(app.client);
  for (const [sid, w] of Object.entries(watcherState)) {
    if (w?.waiting?.length) {
      log(
        'resuming watcher',
        shortId(sid),
        `waiting=${w.waiting.length}`,
        `cursor=${w.cursor}`,
      );
      startWatcher(sid);
    } else {
      delete watcherState[sid];
    }
  }
  saveWatchers();

  // Replay messages that were not finished before the last exit.
  for (const [id, item] of Object.entries(pending)) {
    if (Date.now() - item.queuedAt > REPLAY_MAX_AGE_MS) {
      log('dropping stale pending message', id);
      delete pending[id];
      continue;
    }
    seen.set(id, Date.now());
    dispatch(app.client, item.event, { replayed: true });
  }
  savePending();
})();
