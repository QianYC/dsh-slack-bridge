import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CREDENTIALS_FILE = path.join(
  process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
  '.credentials.yaml',
);
const WAIT_SLICE_MS = 25_000;

const base64Url = (bytes) =>
  Buffer.from(bytes)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

function cookieSigningSecret() {
  const yaml = fs.readFileSync(CREDENTIALS_FILE, 'utf8');
  const match = yaml.match(
    /client-connection\/browser-session:[\s\S]*?secret:\s*['"]?([A-Za-z0-9_-]+)/,
  );
  if (!match)
    throw new Error(`没有在 ${CREDENTIALS_FILE} 里找到 dsh 网页登录密钥`);
  return Buffer.from(
    match[1].replaceAll('-', '+').replaceAll('_', '/'),
    'base64',
  );
}

function browserCookie(authority) {
  const issuedAt = Date.now();
  const body = base64Url(
    JSON.stringify({
      version: 1,
      authority,
      issuedAt,
      expiresAt: issuedAt + 3_600_000,
    }),
  );
  const signature = base64Url(
    crypto.createHmac('sha256', cookieSigningSecret()).update(body).digest(),
  );
  const name = `dsh-auth-${base64Url(crypto.createHash('sha256').update(authority).digest())}`;
  return `${name}=v1.${body}.${signature}`;
}

export class DshWebUnavailable extends Error {}

export function createDshWebClient(baseUrl) {
  const origin = new URL(baseUrl);

  async function call(method, args) {
    let response;
    try {
      response = await fetch(new URL(`/api/${method}`, origin), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: browserCookie(origin.host),
          origin: origin.origin,
        },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: crypto.randomUUID(),
          method,
          payload: { args },
        }),
      });
    } catch (e) {
      throw new DshWebUnavailable(
        `连不上 dsh 网页服务 ${origin.origin}（${e.cause?.code ?? e.message}），请先启动 dsh web`,
      );
    }
    if (!response.ok)
      throw new Error(
        `dsh 网页服务 ${method} 返回 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`,
      );
    const { result } = await response.json();
    if (!result?.ok)
      throw new Error(
        `dsh 网页服务 ${method} 失败：${result?.error?.message ?? JSON.stringify(result)}`,
      );
    return result.value;
  }

  // The sidebar's "默认工作区" group: the first-use Workspace registered by the web GUI.
  // Membership is the Workspace's accounted sessionIds, not the session cwd: sessions
  // created by cwd alone land under "未分组" even when the directory is the same.
  async function defaultWorkspace() {
    const value = await call('workspace/initializeDefault', {});
    if (!value?.workspace)
      throw new Error('dsh 网页里没有默认工作区（可能已被删除），请先在网页上添加工作区');
    return value.workspace;
  }

  // Archived and pinned Session sets of the web sidebar. They travel only on the WebSocket
  // `workspace/follow` stream, so read the registry's persisted state instead
  // ($DSH_HOME/storages/workspace.json, `global.archivedSessionIds` / `pinnedSessionIds`).
  function sidebarSets() {
    try {
      const file = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'storages', 'workspace.json');
      const g = JSON.parse(fs.readFileSync(file, 'utf8')).global ?? {};
      return { archived: new Set(g.archivedSessionIds ?? []), pinned: g.pinnedSessionIds ?? [] };
    } catch {
      return { archived: new Set(), pinned: [] }; // unreadable: list everything, unpinned
    }
  }

  // Sessions of one Workspace as the sidebar shows them: no archived ones, pinned first (most
  // recently pinned first), then by last update.
  async function listSessions(workspace) {
    const { items } = await call('session/list', { _request: {} });
    const members = new Set(workspace.sessionIds);
    const { archived, pinned } = sidebarSets();
    const pinRank = new Map(pinned.map((id, i) => [id, i]));
    return items
      .filter(
        (item) =>
          item.origin !== 'subagent' &&
          !item.parentSessionId &&
          members.has(item.sessionId) &&
          !archived.has(item.sessionId),
      )
      .map((item) => ({
        sessionId: item.sessionId,
        title: item.projections?.values?.title ?? '',
        updatedAt: item.updatedAt,
        running: Boolean(item.running),
        blank: Boolean(item.blank),
        cwd: item.cwd,
        pinned: pinRank.has(item.sessionId),
      }))
      .sort((a, b) => {
        const pa = pinRank.get(a.sessionId) ?? Infinity;
        const pb = pinRank.get(b.sessionId) ?? Infinity;
        return pa !== pb ? pa - pb : b.updatedAt - a.updatedAt;
      });
  }

  function assistantText(record) {
    const content = record?.event?.data?.message?.content ?? [];
    return content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
  }

  async function promptAndWait(sessionId, content, timeoutMs) {
    const { cursor } = await call('session/state', { request: { sessionId } });
    await call('session/prompt', {
      request: {
        requestId: crypto.randomUUID(),
        sessionId,
        mode: 'queue',
        content,
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const sliceMs = Math.max(
        1000,
        Math.min(WAIT_SLICE_MS, deadline - Date.now()),
      );
      const waited = await call('session/wait', {
        request: { sessionId, afterSeq: cursor, timeoutMs: sliceMs },
      });
      if (waited.reason === 'timeout' && Date.now() < deadline) continue;
      const answer =
        waited.output.records.map(assistantText).find(Boolean) ?? '';
      return { reason: waited.reason, text: answer };
    }
  }

  // ---- building blocks for asynchronous delivery (app.js) ----

  async function sessionState(sessionId) {
    return call('session/state', { request: { sessionId } });
  }

  // Put a prompt into the session's inbox without waiting for any answer. A running session gets
  // it as a steer (seen at its next step, like typing into a busy web chat); an idle one starts a
  // turn. Returns the mode actually used.
  async function submit(sessionId, content, { preferSteer = true } = {}) {
    const send = (mode) =>
      call('session/prompt', {
        request: {
          requestId: crypto.randomUUID(),
          sessionId,
          mode,
          content,
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      });
    if (preferSteer) {
      const { running } = await sessionState(sessionId);
      if (running) {
        try {
          await send('steer');
          return 'steer';
        } catch (e) {
          if (!/steer/i.test(String(e?.message ?? e))) throw e; // steer-unavailable: fall back to queue
        }
      }
    }
    await send('queue');
    return 'queue';
  }

  // `turn/end` events in (afterSeq, throughSeq]: how each turn finished, including errors such as
  // a failed LLM call. Pages backwards from throughSeq (bounded).
  async function turnEnds(sessionId, afterSeq, throughSeq) {
    const ends = [];
    let beforeSeq;
    for (let page = 0; page < 6; page++) {
      const request = {
        address: { kind: 'session', sessionId },
        ...(beforeSeq === undefined ? { throughSeq } : { beforeSeq }),
        maxMessages: 40,
      };
      let value;
      try {
        value = await call('session/page', { request });
      } catch (e) {
        // A cut past the log end (state cursor raced ahead of history): read from the end instead.
        if (beforeSeq !== undefined || !/exceeds/i.test(String(e?.message ?? e))) throw e;
        delete request.throughSeq;
        value = await call('session/page', { request });
      }
      const records = (value.records ?? []).map((r) => r.event ?? r);
      for (const ev of records) {
        if (ev.type === 'turn/end' && ev.seq > (afterSeq ?? -1) && ev.seq <= throughSeq) {
          ends.push({ seq: ev.seq, turn: ev.data?.turn, reason: ev.data?.reason ?? {} });
        }
      }
      const seqs = records.map((ev) => ev.seq).filter((s) => typeof s === 'number');
      if (!value.hasMore || !seqs.length || Math.min(...seqs) <= (afterSeq ?? -1)) break;
      beforeSeq = Math.min(...seqs);
    }
    return ends.sort((a, b) => a.seq - b.seq);
  }

  // One bounded wait for the session to stop. Returns the stop reason, the newest assistant text
  // after `afterSeq`, and the cursor to continue from.
  async function waitOnce(sessionId, afterSeq, timeoutMs = WAIT_SLICE_MS) {
    const waited = await call('session/wait', {
      request: { sessionId, afterSeq, timeoutMs },
    });
    return {
      reason: waited.reason,
      text: waited.output.records.map(assistantText).find(Boolean) ?? '',
      cursor: waited.state?.cursor ?? afterSeq,
      pendingInput: waited.state?.pendingInput ?? [],
    };
  }

  // The working directory of one web session (relative file references in its answers resolve here).
  async function sessionCwd(sessionId) {
    const { items } = await call('session/list', { _request: {} });
    return items.find((item) => item.sessionId === sessionId)?.cwd;
  }

  async function createSession(workspace) {
    const { sessionId } = await call('session/create', {
      request: { workspaceId: workspace.workspaceId },
    });
    return sessionId;
  }

  // Selectable permission presets, e.g. workspace-write (ask) and danger-full-access (never).
  async function permissionCatalog() {
    return call('permissionPresets/catalog', {});
  }

  // Run a slash command (e.g. `/permission danger-full-access`) against a session's Agent,
  // exactly as if typed in the web composer; the command is not sent to the model.
  async function executeCommand(sessionId, line) {
    return call('commands/execute', {
      agentId: sessionId,
      line,
      submittedAttachments: [],
    });
  }

  // Switch one session's Permissions selector (sandbox mode + approval policy together).
  async function setPermissionPreset(sessionId, preset) {
    const catalog = await permissionCatalog(); // { options: [{ value, name }], defaultPreset }
    const names = (catalog?.options ?? []).map((option) => option.value);
    if (!names.includes(preset))
      throw new Error(`dsh 没有权限预设 ${preset}（可选：${names.join('、') || '无'}）`);
    return executeCommand(sessionId, `/permission ${preset}`);
  }

  // The session's current preset, as shown by the web Permissions selector.
  async function permissionPreset(sessionId) {
    const value = await call('session/projections', { request: { sessionId } });
    const find = (node) => {
      if (!node || typeof node !== 'object') return undefined;
      if (node.permissions?.currentValue !== undefined) return node.permissions.currentValue;
      for (const child of Object.values(node)) {
        const hit = find(child);
        if (hit !== undefined) return hit;
      }
      return undefined;
    };
    return find(value);
  }

  // Streaming endpoints (`*/follow`): read frames until `pick(frame)` returns a value, then hang up.
  async function firstFrame(method, args, pick, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(new URL(`/api/${method}`, origin), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/x-ndjson, text/event-stream, application/json',
          cookie: browserCookie(origin.host),
          origin: origin.origin,
        },
        body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`dsh 网页服务 ${method} 返回 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffer.search(/\r?\n/)) >= 0) {
          let line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.startsWith('data:')) line = line.slice(5).trim();
          if (!line.startsWith('{')) continue;
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            continue;
          }
          const value = pick(frame);
          if (value !== undefined) return value;
        }
      }
      // Non-streaming JSON body: try the whole buffer once.
      try {
        const value = pick(JSON.parse(buffer));
        if (value !== undefined) return value;
      } catch {}
      throw new Error(`dsh 网页服务 ${method} 没有返回可用的帧`);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  return {
    origin: origin.origin,
    defaultWorkspace,
    listSessions,
    createSession,
    promptAndWait,
    permissionCatalog,
    executeCommand,
    setPermissionPreset,
    permissionPreset,
    sessionCwd,
    sessionState,
    submit,
    waitOnce,
    turnEnds,
    rpc: call,
    firstFrame,
  };
}
