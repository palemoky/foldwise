/**
 * 「自己的 API Key」的服务商预设：设置页选中后填入接口地址（和默认模型），用户仍可手动改。
 * 服务商改了地址或默认模型时，只改这一个文件。
 *
 * 只收 OpenAI 兼容格式的端点（插件请求 `${baseUrl}/chat/completions`）。
 * Anthropic 格式的端点（如 https://api.deepseek.com/anthropic）目前不支持，不要加进来。
 */
import type { ProviderDraft } from './settings';

export interface ByokPreset {
  name: string;
  baseUrl: string;
  /** 选中预设且模型名为空（或还是上一个预设的默认值）时填入；不确定就不写，让用户点「获取模型列表」 */
  defaultModel?: string;
  /** 申请 Key 的页面，来自各家官方文档（2026-12-17 核对）。不需要 Key 的不写 */
  keyUrl?: string;
  /** 申请时容易弄错的地方，显示在设置页的步骤下面 */
  keyNote?: string;
}

export const BYOK_PRESETS: ByokPreset[] = [
  // deepseek-flash：2026-12-12 用 zh fixture 评估过
  {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    name: '通义千问（阿里云百炼）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyUrl: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
    keyNote: '每个地域的 Key 不通用，这里的接口地址对应「华北2（北京）」，创建 Key 时页面右上角要选这个地域。',
  },
  { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys' },
  { name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', keyUrl: 'https://platform.kimi.com/console/api-keys' },
  { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', keyUrl: 'https://cloud.siliconflow.cn/account/ak' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys' },
  {
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', keyUrl: 'https://openrouter.ai/settings/keys' },
  { name: '本机 Ollama', baseUrl: 'http://localhost:11434/v1', keyNote: '先在这台电脑上启动 Ollama 并下载好模型。不需要 Key，API Key 一栏留空。' },
];

const normalize = (url: string) => url.trim().replace(/\/+$/, '');

/** 按接口地址找预设（忽略首尾空白和结尾的斜杠） */
export function findPreset(baseUrl: string): ByokPreset | undefined {
  const url = normalize(baseUrl);
  return url ? BYOK_PRESETS.find((p) => p.baseUrl === url) : undefined;
}

/**
 * 设置页切换服务商：把表单里现有的 Key 和模型名记在原来的接口地址名下，再取出新服务商名下的。
 * 每家的 Key 互不相同，不能把上一家的 Key 带给下一家（那样测试连接时会把 Key 发给别的服务商）。
 * 新服务商没填过时 Key 为空，模型名用预设的默认值。
 */
export function switchProvider(
  drafts: Record<string, ProviderDraft>,
  from: { baseUrl: string; apiKey: string; model: string },
  to: ByokPreset,
): { drafts: Record<string, ProviderDraft>; apiKey: string; model: string } {
  const next = { ...drafts };
  const fromUrl = normalize(from.baseUrl);
  if (fromUrl) next[fromUrl] = { apiKey: from.apiKey.trim(), model: from.model.trim() };
  const saved = next[to.baseUrl];
  return { drafts: next, apiKey: saved?.apiKey ?? '', model: saved?.model || to.defaultModel || '' };
}

/** 接口地址的 origin；不是有效网址时为空串 */
function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return '';
  }
}

/**
 * 设置页里手动改了接口地址（不经过下拉框）：地址换了 origin，表单里的 Key 就不再属于它。
 * 把 Key 记回原地址名下，取出新地址名下存过的；没存过就清空，不能把上一家的 Key 发给新地址。
 *
 * `owner` 是表单里这把 Key 所属的接口地址。为空（或不是网址）说明 Key 是先填的、还不属于任何地址，保留。
 * 同一个 origin 下只改路径（/v1 → /v2）也保留。模型名不是机密，新地址没存过时不动它。
 */
export function retargetBaseUrl(
  drafts: Record<string, ProviderDraft>,
  owner: string,
  form: { baseUrl: string; apiKey: string; model: string },
): { drafts: Record<string, ProviderDraft>; apiKey: string; model: string; keyDropped: boolean } {
  const fromOrigin = originOf(owner);
  const toOrigin = originOf(form.baseUrl);
  if (!fromOrigin || fromOrigin === toOrigin) {
    return { drafts, apiKey: form.apiKey, model: form.model, keyDropped: false };
  }
  const next = { ...drafts };
  if (form.apiKey.trim()) next[normalize(owner)] = { apiKey: form.apiKey.trim(), model: form.model.trim() };
  // 先按完整地址找，再找同一个 origin 下存过的
  const saved =
    next[normalize(form.baseUrl)] ??
    (toOrigin ? Object.entries(next).find(([url]) => originOf(url) === toOrigin)?.[1] : undefined);
  return {
    drafts: next,
    apiKey: saved?.apiKey ?? '',
    model: saved?.model || form.model,
    keyDropped: !!form.apiKey.trim() && !saved?.apiKey,
  };
}
