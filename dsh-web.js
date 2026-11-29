// RPC client for the DeepSeek Harness web server (`dsh web`): POST /api/<method> with the signed
// browser cookie the web client itself uses (secret from $DSH_HOME/.credentials.yaml).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errText } from './util.js';

const DSH_HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const CREDENTIALS_FILE = path.join(DSH_HOME, '.credentials.yaml');
// Archived and pinned sessions only travel on the WebSocket `workspace/follow` stream; the
// workspace registry persists them here (`global.archivedSessionIds` / `pinnedSessionIds`).
const WORKSPACE_STATE_FILE = path.join(DSH_HOME, 'storages', 'workspace.json');
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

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

function sidebarSets() {
  try {
    const g =
      JSON.parse(fs.readFileSync(WORKSPACE_STATE_FILE, 'utf8')).global ?? {};
    return {
      archived: new Set(g.archivedSessionIds ?? []),
      pinned: g.pinnedSessionIds ?? [],
    };
  } catch {
    return { archived: new Set(), pinned: [] }; // unreadable: list everything, unpinned
  }
}

const assistantText = (record) =>
  (record?.event?.data?.message?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();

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
      throw new Error(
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

  const sessionState = (sessionId) =>
    call('session/state', { request: { sessionId } });

  return {
    // The sidebar's "默认工作区": the first-use Workspace registered by the web GUI. Membership is the
    // Workspace's sessionIds, not the session cwd (sessions created by cwd alone land in "未分组").
    async defaultWorkspace() {
      const value = await call('workspace/initializeDefault', {});
      if (!value?.workspace)
        throw new Error(
          'dsh 网页里没有默认工作区（可能已被删除），请先在网页上添加工作区',
        );
      return value.workspace;
    },

    // Sessions of one Workspace as the sidebar shows them: no archived ones, pinned first (most
    // recently pinned first), then by last update.
    async listSessions(workspace) {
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
          pinned: pinRank.has(item.sessionId),
        }))
        .sort(
          (a, b) =>
            (pinRank.get(a.sessionId) ?? Infinity) -
              (pinRank.get(b.sessionId) ?? Infinity) ||
            b.updatedAt - a.updatedAt,
        );
    },

    // The working directory of one session (relative file references in its answers resolve here).
    async sessionCwd(sessionId) {
      const { items } = await call('session/list', { _request: {} });
      return items.find((item) => item.sessionId === sessionId)?.cwd;
    },

    async createSession(workspace) {
      const { sessionId } = await call('session/create', {
        request: { workspaceId: workspace.workspaceId },
      });
      return sessionId;
    },

    // Switch a session's Permissions selector (sandbox mode + approval policy) by running the
    // `/permission <preset>` command as if typed in the web composer; it is not sent to the model.
    async setPermissionPreset(sessionId, preset) {
      const catalog = await call('permissionPresets/catalog', {}); // { options: [{ value, name }], defaultPreset }
      const names = (catalog?.options ?? []).map((option) => option.value);
      if (!names.includes(preset))
        throw new Error(
          `dsh 没有权限预设 ${preset}（可选：${names.join('、') || '无'}）`,
        );
      return call('commands/execute', {
        agentId: sessionId,
        line: `/permission ${preset}`,
        submittedAttachments: [],
      });
    },

    // The session's current preset, as shown by the web Permissions selector.
    async permissionPreset(sessionId) {
      const find = (node) => {
        if (!node || typeof node !== 'object') return undefined;
        if (node.permissions?.currentValue !== undefined)
          return node.permissions.currentValue;
        for (const child of Object.values(node)) {
          const hit = find(child);
          if (hit !== undefined) return hit;
        }
        return undefined;
      };
      return find(
        await call('session/projections', { request: { sessionId } }),
      );
    },

    sessionState,

    // Put a prompt into the session's inbox without waiting for an answer. A running session gets it
    // as a steer (seen at its next step, like typing into a busy web chat); an idle one starts a turn.
    // Returns the mode used.
    async submit(sessionId, content) {
      const send = (mode) =>
        call('session/prompt', {
          request: {
            requestId: crypto.randomUUID(),
            sessionId,
            mode,
            content,
            clientTimeZone: TIME_ZONE,
          },
        });
      if ((await sessionState(sessionId)).running) {
        try {
          await send('steer');
          return 'steer';
        } catch (e) {
          if (!/steer/i.test(errText(e))) throw e; // steer-unavailable: the turn just ended, queue instead
        }
      }
      await send('queue');
      return 'queue';
    },

    // Remove a still-unread queued prompt whose text contains `marker`. Returns whether one was removed.
    async withdrawQueued(sessionId, marker) {
      const item = ((await sessionState(sessionId)).queue ?? []).find((q) =>
        JSON.stringify(q.content).includes(marker),
      );
      if (!item) return false;
      await call('session/updateQueue', {
        request: { sessionId, itemId: item.id, action: { kind: 'remove' } },
      });
      return true;
    },

    // One bounded wait for the session to stop: the stop reason, the newest assistant text after
    // `afterSeq`, and the cursor to continue from.
    async waitOnce(sessionId, afterSeq, timeoutMs) {
      const waited = await call('session/wait', {
        request: { sessionId, afterSeq, timeoutMs },
      });
      return {
        reason: waited.reason,
        text: waited.output.records.map(assistantText).find(Boolean) ?? '',
        cursor: waited.state?.cursor ?? afterSeq,
      };
    },

    // `turn/end` events in (afterSeq, throughSeq]: how each turn finished, including errors such as a
    // failed model call. Pages backwards from throughSeq (at most 6 pages).
    async turnEnds(sessionId, afterSeq, throughSeq) {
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
          // A cut past the log end (the state cursor raced ahead of history): read from the end.
          if (beforeSeq !== undefined || !/exceeds/i.test(errText(e))) throw e;
          delete request.throughSeq;
          value = await call('session/page', { request });
        }
        const records = (value.records ?? []).map((r) => r.event ?? r);
        for (const ev of records) {
          if (
            ev.type === 'turn/end' &&
            ev.seq > (afterSeq ?? -1) &&
            ev.seq <= throughSeq
          )
            ends.push({ seq: ev.seq, reason: ev.data?.reason ?? {} });
        }
        const seqs = records
          .map((ev) => ev.seq)
          .filter((s) => typeof s === 'number');
        if (
          !value.hasMore ||
          !seqs.length ||
          Math.min(...seqs) <= (afterSeq ?? -1)
        )
          break;
        beforeSeq = Math.min(...seqs);
      }
      return ends.sort((a, b) => a.seq - b.seq);
    },
  };
}
