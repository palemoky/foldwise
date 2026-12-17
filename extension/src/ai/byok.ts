import { runClassify, runOrganize } from '@sb/shared';
import type { ChatFn } from '@sb/shared';
import { EngineError } from './errors';
import { getSettings } from './settings';
import type { ByokConfig } from './settings';
import type { Engine } from './types';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function parseUrl(baseUrl: string): URL | null {
  try {
    return new URL(normalizeBase(baseUrl));
  } catch {
    return null;
  }
}

function hostOf(baseUrl: string): string {
  return parseUrl(baseUrl)?.host ?? baseUrl;
}

function isComplete(config: ByokConfig | undefined): config is ByokConfig {
  if (!config?.baseUrl?.trim() || !config.model?.trim()) return false;
  const url = parseUrl(config.baseUrl);
  if (!url) return false;
  return Boolean(config.apiKey?.trim()) || LOCAL_HOSTS.has(url.hostname);
}

function headers(apiKey: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey.trim()) h.Authorization = `Bearer ${apiKey.trim()}`;
  return h;
}

// 报错文案不带 key：只用状态码和响应体，而响应体由服务商返回，不含我们发的 header
async function httpError(res: Response, apiKey: string): Promise<EngineError> {
  const status = res.status;
  if (status === 401 || status === 403) return new EngineError('API Key 无效或没有权限', 'byok', status);
  if (status === 402) return new EngineError('账户余额不足，请到服务商那里充值', 'byok', status);
  if (status === 404) return new EngineError('接口地址或模型名不对', 'byok', status);
  if (status === 429) return new EngineError('请求太频繁或额度用完', 'byok', status);
  // 有些网关会在报错里回显请求头或 key（如 "Incorrect API key: sk-..."），拼进文案前先抹掉
  const key = apiKey.trim();
  const raw = await res.text().catch(() => '');
  const body = (key ? raw.split(key).join('***') : raw).slice(0, 200);
  return new EngineError(`请求失败（${status}）：${body}`, 'byok', status);
}

async function post(config: ByokConfig, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(`${normalizeBase(config.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: headers(config.apiKey),
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new EngineError(`连不上 ${hostOf(config.baseUrl)}`, 'byok');
  }
}

interface Reply {
  content: string;
  /** 模型把输出花在了思考上：有思考内容，或者输出因为长度被截断 */
  thought: boolean;
}

/** 某个「接口地址 + 模型」不接受的可选参数。记住后不用每次都先撞一次 400 */
interface Quirks {
  noThinkingParam?: boolean;
  noJsonMode?: boolean;
}
const quirks = new Map<string, Quirks>();
/** 服务可能不认识的可选参数，按去掉的先后排列 */
const OPTIONAL_PARAMS = ['thinking', 'response_format'];

/** 仅供测试：清掉记住的参数兼容情况 */
export function resetByokQuirks(): void {
  quirks.clear();
}

// 分类不需要思考：默认开启思考的模型（如 deepseek-flash，2026-12 实测）会把 max_tokens 用在思考上，
// content 为空，而且更慢更贵。所以默认带上 thinking: disabled（DeepSeek、智谱、火山等用这个写法）。
// 不认识这个参数的服务会回 400，那时去掉重发，并记住。
async function send(
  config: ByokConfig,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<Reply> {
  const key = `${normalizeBase(config.baseUrl)}\n${config.model}`;
  const known = quirks.get(key) ?? {};
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: maxTokens,
    temperature: 0,
  };
  if (!known.noJsonMode) body.response_format = { type: 'json_object' };
  if (!known.noThinkingParam) body.thinking = { type: 'disabled' };

  let res = await post(config, body, signal);
  if (res.status === 400) {
    const present = OPTIONAL_PARAMS.filter((p) => p in body);
    // 报错里只点名了一个参数时先去掉它。两个都出现多半是服务回显了整个请求体，不能当线索
    const text = await res.clone().text().catch(() => '');
    const named = present.filter((p) => text.includes(p));
    const singles = named.length === 1 ? [...named, ...present.filter((p) => p !== named[0])] : present;
    // 每次只去掉一个，都不行再一起去掉：否则会把其实支持的参数误记成不支持
    const attempts: string[][] = singles.map((p) => [p]);
    if (present.length > 1) attempts.push(present);
    for (const drop of attempts) {
      const trial = { ...body };
      for (const p of drop) delete trial[p];
      res = await post(config, trial, signal);
      if (res.status === 400) continue;
      for (const p of drop) delete body[p];
      break;
    }
  }
  if (!res.ok) throw await httpError(res, config.apiKey);
  quirks.set(key, { noThinkingParam: !('thinking' in body), noJsonMode: !('response_format' in body) });

  const data = (await res.json().catch(() => null)) as {
    choices?: { finish_reason?: unknown; message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }[];
  } | null;
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const content = typeof message?.content === 'string' ? message.content.trim() : '';
  const reasoning = message?.reasoning_content ?? message?.reasoning;
  return { content, thought: (typeof reasoning === 'string' && reasoning.length > 0) || choice?.finish_reason === 'length' };
}

async function complete(
  config: ByokConfig,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<string> {
  let reply = await send(config, prompt, maxTokens, signal);
  // 没在思考却全是空白：JSON 模式下有的服务偶尔会这样（DeepSeek 文档建议重试）
  if (!reply.content && !reply.thought) reply = await send(config, prompt, maxTokens, signal);
  if (!reply.content) {
    // 已经要求过关掉思考（或服务不支持关），模型还是把输出用在了思考上：只能换模型
    throw new EngineError(
      reply.thought ? '这个模型把输出都用在了思考上，没有给出答案。请换一个不带思考的模型' : '模型返回了空内容',
      'byok',
    );
  }
  return reply.content;
}

async function makeChat(): Promise<ChatFn> {
  const { byok } = await getSettings();
  if (!isComplete(byok)) throw new EngineError('还没有填 API Key', 'byok');
  return (prompt, options) => complete(byok, prompt, options.maxTokens, options.signal);
}

export function createByokEngine(): Engine {
  return {
    id: 'byok',
    async availability() {
      const { byok } = await getSettings();
      if (!isComplete(byok)) return { state: 'needs-setup', reason: '还没有填 API Key' };
      const origin = parseUrl(byok.baseUrl)!.origin;
      const granted = await chrome.permissions.contains({ origins: [`${origin}/*`] });
      if (!granted) return { state: 'needs-setup', reason: `还没有授权访问 ${hostOf(byok.baseUrl)}` };
      return { state: 'ready' };
    },
    async classify(input) {
      return runClassify(await makeChat(), input);
    },
    async organize(input, options) {
      return runOrganize(await makeChat(), input, options);
    },
  };
}

export async function testByokConfig(config: ByokConfig): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await complete(config, '请只回复 JSON：{"ok":true}', 16);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function listByokModels(config: Pick<ByokConfig, 'baseUrl' | 'apiKey'>): Promise<string[]> {
  try {
    const res = await fetch(`${normalizeBase(config.baseUrl)}/models`, { headers: headers(config.apiKey) });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id?: unknown }[] };
    return (data.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string')
      .sort();
  } catch {
    return [];
  }
}
