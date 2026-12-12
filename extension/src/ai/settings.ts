import type { EngineId } from './types';

export interface ByokConfig {
  /** OpenAI 兼容端点的根，如 https://api.deepseek.com（不含 /chat/completions） */
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** 某个接口地址下填过的 Key 和模型名 */
export interface ProviderDraft {
  apiKey: string;
  model: string;
}

export interface Settings {
  /** auto = 按 本地 → 自己的 Key → 积分 取第一个可用的 */
  engine: 'auto' | EngineId;
  /** 当前使用的配置 */
  byok?: ByokConfig;
  /**
   * 每个接口地址各自保存过的 Key 和模型名，用于设置页切换服务商时带出对应的 Key。
   * 和 byok 一样只存在本机的 chrome.storage.local。
   */
  byokSaved?: Record<string, ProviderDraft>;
  /**
   * 收藏时的自动推荐是否允许使用账户积分（每次 1 积分）。默认关闭：
   * 自动推荐没有逐次确认，不能在用户没明确同意的情况下花积分
   */
  autoClassifyWithCredits?: boolean;
}

const KEY = 'settings';
const DEFAULTS: Settings = { engine: 'auto' };

// API Key 只存在本机的 chrome.storage.local，不同步、不上传
export async function getSettings(): Promise<Settings> {
  const { [KEY]: stored } = await chrome.storage.local.get(KEY);
  return { ...DEFAULTS, ...(stored as Partial<Settings> | undefined) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}
