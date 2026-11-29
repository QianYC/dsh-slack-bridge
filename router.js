// Intent router for DM messages: picks which dsh web session ("默认工作区") a message belongs to,
// or decides it needs a new session. Uses a light model through the local OpenAI-compatible
// endpoint (copilot-api). Only the routing decision is made here; execution stays in the sessions.

import fs from 'node:fs';
import path from 'node:path';

const MAX_CANDIDATES = 12;
const SUMMARY_CHARS = 220;
const MAX_CORRECTIONS = 8;

// Bearer key for copilot-api. Since copilot-api enforces auth.apiKeyConfigs (Nov 2026; "Bearer local" now gets
// 401), use DSH_BOT_ROUTER_KEY / LOCAL_API_KEY when set, otherwise the first key in copilot-api's own config.
// Read per request so a key rotated in copilot-api is picked up without restarting the bot.
const COPILOT_API_CONFIG = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.local', 'share', 'copilot-api', 'config.json');
function routerApiKey() {
  const fromEnv = process.env.DSH_BOT_ROUTER_KEY || process.env.LOCAL_API_KEY;
  if (fromEnv) return fromEnv;
  try {
    const key = JSON.parse(fs.readFileSync(COPILOT_API_CONFIG, 'utf8'))?.auth?.apiKeyConfigs?.[0]?.key;
    if (typeof key === 'string' && key) return key;
  } catch {}
  return 'local';
}

const clip = (text, n) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

// The first complete top-level {...} in model output: brace matching that respects JSON strings,
// so trailing commentary or a second object after the JSON does not break parsing.
export function firstJsonObject(text) {
  const s = String(text ?? '');
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          break; // not valid JSON from this '{'; try the next one
        }
      }
    }
  }
  return null;
}

// Human-visible text of one session record: `user/message` keeps its content on `data`,
// `assistant/message` on `data.message`. Strips the bridge's "[来自 Slack，…]" prefix and the
// runtime-context lines the web client appends to user turns.
const CONTEXT_LINE = /^(Time sampled while|Browser time zone|Elapsed since|Current runtime context|Current working directory|Current DSH|Approval prompts|<system-reminder>)/;
function messageTextOf(record) {
  const ev = record?.event ?? record;
  let role;
  let content;
  if (ev?.type === 'user/message') {
    role = 'user';
    content = ev.data?.content;
  } else if (ev?.type === 'assistant/message') {
    role = 'assistant';
    content = ev.data?.message?.content;
  } else {
    return null;
  }
  let text = (content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  if (role === 'user') {
    text = text
      .split('\n')
      .filter((line) => !CONTEXT_LINE.test(line.trim()))
      .join(' ')
      .replace(/^\s*\[来自 Slack，[^\]]*\]\s*/, '');
  }
  return { role, text: text.trim() };
}

export function createRouter({ dshWeb, log, stateDir, llmBaseUrl, model, timeoutMs = 20000, summaryMode = 'full', reasoningEffort = 'low' }) {
  // summaryMode: 'full' = title + first request + last two turns; 'recent' = title + last two turns;
  // 'title' = titles only (no session reads at all).
  const stateFile = path.join(stateDir, 'router.json');
  let state = { channels: {}, corrections: [] };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
  } catch {}
  const save = () => {
    const tmp = `${stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, stateFile);
  };
  const summaries = new Map(); // sessionId -> { updatedAt, user, assistant }

  const firstRequests = new Map(); // sessionId -> first user request (never changes)

  async function firstRequest(sessionId) {
    if (firstRequests.has(sessionId)) return firstRequests.get(sessionId);
    let first = '';
    try {
      // Page backwards from the end until the oldest records are reached (bounded).
      let beforeSeq;
      for (let i = 0; i < 40; i++) {
        const page = await dshWeb.rpc('session/page', {
          request: { address: { kind: 'session', sessionId }, maxMessages: 50, ...(beforeSeq ? { beforeSeq } : {}) },
        });
        const records = page.records ?? [];
        for (const record of records) {
          const m = messageTextOf(record);
          if (m?.role === 'user' && m.text) {
            first = m.text; // keep overwriting: the earliest user message in this page wins below
            break;
          }
        }
        const seqs = records.map((r) => (r.event ?? r)?.seq).filter((s) => typeof s === 'number');
        if (!page.hasMore || !seqs.length) break;
        beforeSeq = Math.min(...seqs);
      }
    } catch (e) {
      log('router first-request lookup failed', sessionId, String(e?.message ?? e));
    }
    const value = clip(first, 140);
    firstRequests.set(sessionId, value);
    return value;
  }

  async function summarize(item) {
    if (summaryMode === 'title') return { updatedAt: item.updatedAt, first: '', user: '', assistant: '' };
    const cached = summaries.get(item.sessionId);
    if (cached && cached.updatedAt === item.updatedAt) return cached;
    const users = [];
    let assistant = '';
    try {
      // The last two turns: their user requests and the final assistant text.
      const page = await dshWeb.rpc('session/page', {
        request: { address: { kind: 'session', sessionId: item.sessionId }, turnWindow: { minMessages: 2, minTurns: 2 } },
      });
      for (const record of page.records ?? []) {
        const m = messageTextOf(record);
        if (!m?.text) continue;
        if (m.role === 'user') users.push(m.text);
        if (m.role === 'assistant') assistant = m.text;
      }
    } catch (e) {
      log('router summary failed', item.sessionId, String(e?.message ?? e));
    }
    const user = users
      .slice(-2)
      .map((u) => clip(u, 140))
      .join(' ｜ ');
    const value = {
      updatedAt: item.updatedAt,
      first: summaryMode === 'full' ? await firstRequest(item.sessionId) : '',
      user: clip(user, SUMMARY_CHARS + 80),
      assistant: clip(assistant, SUMMARY_CHARS),
    };
    summaries.set(item.sessionId, value);
    return value;
  }

  async function candidates(workspace) {
    const items = (await dshWeb.listSessions(workspace)).filter((item) => !item.blank).slice(0, MAX_CANDIDATES);
    return Promise.all(items.map(async (item) => ({ ...item, summary: await summarize(item) })));
  }

  function buildMessages({ text, recent, list, currentId }) {
    const fmtTime = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false });
    const lines = list.map((c, i) => {
      const flags = [c.sessionId === currentId ? '当前会话' : '', c.running ? '正在运行' : ''].filter(Boolean).join('，');
      return [
        `[${i + 1}] 「${c.title || '（无标题）'}」 最近更新 ${fmtTime(c.updatedAt)}${flags ? `（${flags}）` : ''}`,
        c.summary.first ? `    最初的请求：${c.summary.first}` : '',
        c.summary.user ? `    最近的请求：${c.summary.user}` : '',
        c.summary.assistant ? `    最近的回答：${c.summary.assistant}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    });
    const corrections = state.corrections.slice(-MAX_CORRECTIONS).map((c) => `- 「${clip(c.text, 80)}」应该发给「${c.to}」，不是「${c.from}」`);
    const system = [
      '你是一个消息路由器。主人在 Slack 私信里给 AI 助手发消息；后台有多个独立的 DeepSeek Harness 会话，每个会话负责一个话题或任务。',
      '你唯一的工作是判断这条新消息该交给哪个已有会话继续处理，还是需要新开一个会话。不要回答消息本身。',
      '规则：',
      '1. 消息在继续、追问、修改、反馈或验收某个会话的话题/任务时，选那个会话。',
      '2. 指代不明、没有新话题的短消息（“继续”“好的”“为什么”“结果呢”“那个怎么样了”）一律选“当前会话”，即使别的会话正在运行或更新得更晚；只有最近的对话明确指向别的会话时才例外。',
      '3. 与所有会话都无关的新话题、新任务，或一个独立的小问题（如生活常识、一次性问答），选 new。',
      '4. 消息里的关键词（产品名、功能名、项目名，如 gmail、邮件、slack bot、股票、行程）与某个会话的标题或摘要吻合时，选那个会话，即使摘要里没有完全一样的讨论。',
      '5. “你还记得吗”“之前/今天讨论的…”“上次那个…”说明在找已有会话的上下文，不要选 new，选最相关的会话。',
      '6. 关于这个 Slack 机器人本身、会话管理、路由的问题，选标题与之相关的会话；没有就 new。',
      '7. 私信里机器人的回复开头的【标题】表示那条回复来自哪个会话，可以用来理解最近的对话属于谁。',
      '8. 会话的主题以“标题”为准。如果提供了“最初的请求/最近的请求/回答”，它们只用来了解进展：可能是以前被误发进来的消息，与标题主题明显不符时忽略它们。',
      '只输出一个 JSON 对象，不要其他文字：{"action":"route"或"new","session":候选编号、"current"（当前会话）或null,"confidence":0到1的小数,"reason":"不超过20个字"}',
    ].join('\n');
    const currentIndex = list.findIndex((c) => c.sessionId === currentId);
    const user = [
      currentIndex >= 0
        ? `当前会话（主人上一条消息发给的会话）：[${currentIndex + 1}]「${list[currentIndex].title || '（无标题）'}」`
        : '当前会话：无',
      '',
      '候选会话（新→旧）：',
      lines.length ? lines.join('\n') : '（没有已有会话）',
      corrections.length ? `\n主人以前纠正过的路由（参考）：\n${corrections.join('\n')}` : '',
      recent ? `\n私信里最近的消息（旧→新）：\n${recent}` : '',
      `\n新消息：\n${clip(text, 1500) || '（空消息，可能只有附件）'}`,
    ]
      .filter(Boolean)
      .join('\n');
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  let reasoningParam = Boolean(reasoningEffort); // dropped automatically for models that reject it
  let lastUsage;

  // OpenAI Responses API only: copilot-api serves every model family there (Claude, GPT, Grok,
  // MAI), and it is the same endpoint the DSH sessions use. The output cap must leave room for any
  // hidden reasoning, or the answer can be cut off before the JSON.
  function requestBody(messages, withReasoning) {
    return {
      model,
      instructions: messages.find((m) => m.role === 'system')?.content ?? '',
      input: messages
        .filter((m) => m.role !== 'system')
        .map((m) => m.content)
        .join('\n\n'),
      max_output_tokens: 1500,
      stream: false,
      ...(withReasoning ? { reasoning: { effort: reasoningEffort } } : {}),
    };
  }

  function outputText(body) {
    if (typeof body.output_text === 'string') return body.output_text;
    return (body.output ?? [])
      .flatMap((item) => item.content ?? [])
      .filter((c) => c.type === 'output_text' || c.type === 'text')
      .map((c) => c.text)
      .join('');
  }

  async function askModel(messages) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const send = () =>
        fetch(`${llmBaseUrl.replace(/\/$/, '')}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${routerApiKey()}` },
          body: JSON.stringify(requestBody(messages, reasoningParam)),
          signal: controller.signal,
        });
      let response = await send();
      if (response.status === 400 && reasoningParam && /reasoning/i.test(await response.clone().text())) {
        reasoningParam = false;
        response = await send();
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      const body = await response.json();
      lastUsage = body.usage;
      const content = outputText(body);
      const parsed = firstJsonObject(content);
      if (!parsed) throw new Error(`no JSON object in router output (status=${body.status}, usage=${JSON.stringify(body.usage ?? {})}): ${clip(content, 200)}`);
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  // One retry before giving up: router output is occasionally malformed or the call times out.
  async function askModelWithRetry(messages) {
    try {
      return await askModel(messages);
    } catch (e) {
      log('router model attempt 1 failed; retrying', String(e?.message ?? e));
      return askModel(messages);
    }
  }

  /**
   * Decide where a DM message goes.
   * @returns {{ action: 'route'|'new', sessionId?: string, title?: string, confidence: number, reason: string, via: 'llm'|'fallback' }}
   */
  async function decide({ workspace, text, recent, currentId }) {
    const list = await candidates(workspace);
    const t0 = Date.now();
    try {
      const out = await askModelWithRetry(buildMessages({ text, recent, list, currentId }));
      const confidence = Math.max(0, Math.min(1, Number(out.confidence) || 0));
      const reason = clip(out.reason, 40);
      const current = list.find((c) => c.sessionId === currentId);
      const ms = Date.now() - t0;
      // "current", or a low-confidence pick for a short ambiguous message ("继续", "为什么"), stays
      // with the current session. A message with a real topic follows the model even when unsure.
      const ambiguous = String(text ?? '').replace(/\s+/g, '').length <= 12;
      if (current && (out.session === 'current' || (ambiguous && out.action === 'route' && confidence < 0.5))) {
        return { action: 'route', sessionId: current.sessionId, title: current.title, confidence, reason, via: 'llm', ms };
      }
      if (out.action === 'route') {
        const pick = list[Number(out.session) - 1];
        if (pick) return { action: 'route', sessionId: pick.sessionId, title: pick.title, confidence, reason, via: 'llm', ms };
        // "route" without a usable index (null, out of range) means the current session.
        if (current) return { action: 'route', sessionId: current.sessionId, title: current.title, confidence, reason, via: 'llm', ms };
      }
      if (out.action === 'new') return { action: 'new', confidence, reason, via: 'llm', ms };
      throw new Error(`unusable router output: ${clip(JSON.stringify(out), 120)}`);
    } catch (e) {
      log('router model failed', String(e?.message ?? e));
      // Without a model answer, a session whose title the message names outright still wins
      // ("台北行程把这些地点…" -> 「台北行程」); otherwise stay with the current session.
      const core = (title) => String(title ?? '').split(/\s*[·|｜]\s*/)[0].trim();
      const named = list
        .filter((c) => core(c.title).length >= 2 && String(text ?? '').includes(core(c.title)))
        .sort((a, b) => core(b.title).length - core(a.title).length)[0];
      if (named) return { action: 'route', sessionId: named.sessionId, title: named.title, confidence: 0, reason: '路由模型不可用，按消息里提到的会话名', via: 'fallback' };
      const current = list.find((c) => c.sessionId === currentId);
      return current
        ? { action: 'route', sessionId: current.sessionId, title: current.title, confidence: 0, reason: '路由模型不可用，沿用当前会话', via: 'fallback' }
        : { action: 'new', confidence: 0, reason: '路由模型不可用', via: 'fallback' };
    }
  }

  const channel = (id) => (state.channels[id] ??= { auto: true });

  return {
    decide,
    lastUsage: () => lastUsage,
    isAuto: (id) => channel(id).auto !== false,
    setAuto(id, on) {
      channel(id).auto = on;
      save();
    },
    lastRoute: (id) => channel(id).last,
    noteRouted(id, info) {
      channel(id).last = { ...info, at: Date.now() };
      save();
    },
    noteManual(id, sessionId, title) {
      // A plain manual switch is not a correction (it may just change topic); corrections are
      // recorded explicitly through recordCorrection() by `/ss move`.
      const ch = channel(id);
      ch.manualAt = Date.now();
      ch.last = { sessionId, title, auto: false, at: Date.now(), text: '' };
      save();
    },
    recordCorrection(text, from, to) {
      state.corrections.push({ text, from, to, at: new Date().toISOString() });
      state.corrections = state.corrections.slice(-50);
      save();
      log('router correction recorded', JSON.stringify(clip(text, 60)), '->', to);
    },
    dropCorrections(predicate) {
      const before = state.corrections.length;
      state.corrections = state.corrections.filter((c) => !predicate(c));
      if (state.corrections.length !== before) save();
      return before - state.corrections.length;
    },
    manualAt: (id) => channel(id).manualAt ?? 0,
  };
}
