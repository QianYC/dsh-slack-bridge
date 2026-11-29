// Intent router for DM messages: picks which dsh web session ("默认工作区") a message belongs to,
// or decides it needs a new session. A light model behind a local OpenAI Responses-compatible
// endpoint (e.g. copilot-api) sees the candidate session titles, the recent DM lines and past
// corrections. Titles only: session contents drift and absorb misrouted messages, and measured
// less accurate. Only the routing decision is made here; execution stays in the sessions.

import os from 'node:os';
import path from 'node:path';
import { clip, errText, loadJson, saveJson } from './util.js';

const MAX_CANDIDATES = 12;
const MAX_CORRECTIONS_SHOWN = 8;
const MAX_CORRECTIONS_KEPT = 50;

// Bearer key for the router endpoint: DSH_BOT_ROUTER_KEY / LOCAL_API_KEY, otherwise the first key
// in copilot-api's own config (it enforces auth.apiKeyConfigs). Read per request so a rotated key
// is picked up without a restart.
const COPILOT_API_CONFIG = path.join(
  os.homedir(),
  '.local',
  'share',
  'copilot-api',
  'config.json',
);
function routerApiKey() {
  const key =
    process.env.DSH_BOT_ROUTER_KEY ||
    process.env.LOCAL_API_KEY ||
    loadJson(COPILOT_API_CONFIG, {})?.auth?.apiKeyConfigs?.[0]?.key;
  return typeof key === 'string' && key ? key : 'local';
}

// The first complete top-level {...} in model output: brace matching that respects JSON strings, so
// commentary or a second object after the JSON does not break parsing.
function firstJsonObject(text) {
  const s = String(text ?? '');
  for (
    let start = s.indexOf('{');
    start >= 0;
    start = s.indexOf('{', start + 1)
  ) {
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

const SYSTEM_PROMPT = [
  '你是一个消息路由器。主人在 Slack 私信里给 AI 助手发消息；后台有多个独立的 DeepSeek Harness 会话，每个会话负责一个话题或任务。',
  '你唯一的工作是判断这条新消息该交给哪个已有会话继续处理，还是需要新开一个会话。不要回答消息本身。',
  '规则：',
  '1. 消息在继续、追问、修改、反馈或验收某个会话的话题/任务时，选那个会话。',
  '2. 指代不明、没有新话题的短消息（“继续”“好的”“为什么”“结果呢”“那个怎么样了”）一律选“当前会话”，即使别的会话正在运行或更新得更晚；只有最近的对话明确指向别的会话时才例外。',
  '3. 与所有会话都无关的新话题、新任务，或一个独立的小问题（如生活常识、一次性问答），选 new。',
  '4. 消息里的关键词（产品名、功能名、项目名）与某个会话的标题吻合时，选那个会话。',
  '5. “你还记得吗”“之前/今天讨论的…”“上次那个…”说明在找已有会话的上下文，不要选 new，选最相关的会话。',
  '6. 关于这个 Slack 机器人本身、会话管理、路由的问题，选标题与之相关的会话；没有就 new。',
  '7. 私信里机器人的回复开头的【标题】表示那条回复来自哪个会话，可以用来理解最近的对话属于谁。',
  '只输出一个 JSON 对象，不要其他文字：{"action":"route"或"new","session":候选编号、"current"（当前会话）或null,"confidence":0到1的小数,"reason":"不超过20个字"}',
].join('\n');

export function createRouter({
  dshWeb,
  log,
  stateDir,
  llmBaseUrl,
  model,
  timeoutMs = 20000,
}) {
  const stateFile = path.join(stateDir, 'router.json');
  const state = { channels: {}, corrections: [], ...loadJson(stateFile, {}) };
  const save = () => saveJson(stateFile, state);
  const channel = (id) => (state.channels[id] ??= { auto: true });

  function userPrompt({ text, recent, list, currentId }) {
    const fmtTime = (ms) =>
      new Date(ms).toLocaleString('zh-CN', { hour12: false });
    const lines = list.map((c, i) => {
      const flags = [
        c.sessionId === currentId ? '当前会话' : '',
        c.running ? '正在运行' : '',
      ]
        .filter(Boolean)
        .join('，');
      return `[${i + 1}] 「${c.title || '（无标题）'}」 最近更新 ${fmtTime(c.updatedAt)}${flags ? `（${flags}）` : ''}`;
    });
    const corrections = state.corrections
      .slice(-MAX_CORRECTIONS_SHOWN)
      .map(
        (c) =>
          `- 「${clip(c.text, 80)}」应该发给「${c.to}」，不是「${c.from}」`,
      );
    const current = list.findIndex((c) => c.sessionId === currentId);
    return [
      current >= 0
        ? `当前会话（主人上一条消息发给的会话）：[${current + 1}]「${list[current].title || '（无标题）'}」`
        : '当前会话：无',
      '',
      '候选会话（新→旧）：',
      lines.length ? lines.join('\n') : '（没有已有会话）',
      corrections.length
        ? `\n主人以前纠正过的路由（参考）：\n${corrections.join('\n')}`
        : '',
      recent ? `\n私信里最近的消息（旧→新）：\n${recent}` : '',
      `\n新消息：\n${clip(text, 1500) || '（空消息，可能只有附件）'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  // OpenAI Responses API: copilot-api serves every model family there. The output cap leaves room
  // for any hidden reasoning, which would otherwise cut the answer off before the JSON.
  async function askModel(input) {
    const response = await fetch(`${llmBaseUrl.replace(/\/$/, '')}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${routerApiKey()}`,
      },
      body: JSON.stringify({
        model,
        instructions: SYSTEM_PROMPT,
        input,
        max_output_tokens: 1500,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok)
      throw new Error(
        `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
      );
    const body = await response.json();
    const content =
      typeof body.output_text === 'string'
        ? body.output_text
        : (body.output ?? [])
            .flatMap((item) => item.content ?? [])
            .filter((c) => c.type === 'output_text' || c.type === 'text')
            .map((c) => c.text)
            .join('');
    const parsed = firstJsonObject(content);
    if (!parsed)
      throw new Error(
        `no JSON object in router output (status=${body.status}): ${clip(content, 200)}`,
      );
    return parsed;
  }

  /**
   * Decide where a DM message goes.
   * @returns {{ action: 'route'|'new', sessionId?: string, title?: string, confidence: number, reason: string, via: 'llm'|'fallback', ms?: number }}
   */
  async function decide({ workspace, text, recent, currentId }) {
    const list = (await dshWeb.listSessions(workspace))
      .filter((item) => !item.blank)
      .slice(0, MAX_CANDIDATES);
    const current = list.find((c) => c.sessionId === currentId);
    const routeTo = (c, rest) => ({
      action: 'route',
      sessionId: c.sessionId,
      title: c.title,
      ...rest,
    });
    const t0 = Date.now();
    try {
      const input = userPrompt({ text, recent, list, currentId });
      let out;
      try {
        out = await askModel(input);
      } catch (e) {
        // One retry: the output is occasionally malformed or the call times out.
        log('router model attempt 1 failed; retrying', errText(e));
        out = await askModel(input);
      }
      const rest = {
        confidence: Math.max(0, Math.min(1, Number(out.confidence) || 0)),
        reason: clip(out.reason, 40),
        via: 'llm',
        ms: Date.now() - t0,
      };
      // "current", or a low-confidence pick for a short ambiguous message ("继续", "为什么"), stays with
      // the current session. A message with a real topic follows the model even when unsure.
      const ambiguous = String(text ?? '').replace(/\s+/g, '').length <= 12;
      if (
        current &&
        (out.session === 'current' ||
          (ambiguous && out.action === 'route' && rest.confidence < 0.5))
      )
        return routeTo(current, rest);
      if (out.action === 'route') {
        const pick = list[Number(out.session) - 1] ?? current; // no usable index means the current session
        if (pick) return routeTo(pick, rest);
      }
      if (out.action === 'new') return { action: 'new', ...rest };
      throw new Error(
        `unusable router output: ${clip(JSON.stringify(out), 120)}`,
      );
    } catch (e) {
      log('router model failed', errText(e));
      // Without a model answer, a session the message names outright still wins ("台北行程把这些地点…"
      // -> 「台北行程」); otherwise stay with the current session.
      const core = (title) =>
        String(title ?? '')
          .split(/\s*[·|｜]\s*/)[0]
          .trim();
      const named = list
        .filter(
          (c) =>
            core(c.title).length >= 2 &&
            String(text ?? '').includes(core(c.title)),
        )
        .sort((a, b) => core(b.title).length - core(a.title).length)[0];
      const fallback = { confidence: 0, via: 'fallback' };
      if (named)
        return routeTo(named, {
          ...fallback,
          reason: '路由模型不可用，按消息里提到的会话名',
        });
      if (current)
        return routeTo(current, {
          ...fallback,
          reason: '路由模型不可用，沿用当前会话',
        });
      return { action: 'new', ...fallback, reason: '路由模型不可用' };
    }
  }

  return {
    decide,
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
    // A plain manual switch is not a correction (it may just change topic); `/ss move` records one.
    noteManual(id, sessionId, title) {
      channel(id).last = {
        sessionId,
        title,
        auto: false,
        at: Date.now(),
        text: '',
      };
      save();
    },
    recordCorrection(text, from, to) {
      state.corrections = [
        ...state.corrections,
        { text, from, to, at: new Date().toISOString() },
      ].slice(-MAX_CORRECTIONS_KEPT);
      save();
      log(
        'router correction recorded',
        JSON.stringify(clip(text, 60)),
        '->',
        to,
      );
    },
  };
}
