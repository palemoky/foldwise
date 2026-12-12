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
}

export const BYOK_PRESETS: ByokPreset[] = [
  // deepseek-flash：2026-12-12 用 zh fixture 评估过
  { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', defaultModel: 'deepseek-flash' },
  { name: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1' },
  { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: '本机 Ollama', baseUrl: 'http://localhost:11434/v1' },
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
