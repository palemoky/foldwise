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

async function complete(
  config: ByokConfig,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<string> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: maxTokens,
    temperature: 0,
    response_format: { type: 'json_object' },
  };
  let res = await post(config, body, signal);
  if (res.status === 400) {
    // 有些兼容服务不支持 response_format，去掉再试一次
    delete body.response_format;
    res = await post(config, body, signal);
  }
  if (!res.ok) throw await httpError(res, config.apiKey);
  const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[] } | null;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new EngineError('模型返回了空内容', 'byok', res.status);
  return content;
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
    await complete(config, '请只回复 {"ok":true}', 16);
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
