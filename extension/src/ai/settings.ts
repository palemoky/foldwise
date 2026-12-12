import { ENGINE_ORDER, type EngineId } from './types';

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
  /** auto = 按 自己的 Key → 本地模型 取第一个可用的 */
  engine: 'auto' | EngineId;
  /** 当前使用的配置 */
  byok?: ByokConfig;
  /**
   * 每个接口地址各自保存过的 Key 和模型名，用于设置页切换服务商时带出对应的 Key。
   * 和 byok 一样只存在本机的 chrome.storage.local。
   */
  byokSaved?: Record<string, ProviderDraft>;
}

const KEY = 'settings';
const DEFAULTS: Settings = { engine: 'auto' };

// 旧版本存过已经去掉的档位（如 'cloud'）或别的值，一律按自动处理，免得锁定在一个不存在的引擎上
function normalizeEngine(value: unknown): Settings['engine'] {
  return (ENGINE_ORDER as readonly unknown[]).includes(value) ? (value as EngineId) : 'auto';
}

// API Key 只存在本机的 chrome.storage.local，不同步、不上传
export async function getSettings(): Promise<Settings> {
  const { [KEY]: stored } = await chrome.storage.local.get(KEY);
  const raw = (stored ?? {}) as Partial<Settings> & Record<string, unknown>;
  // 只取认识的字段：旧版本留下的多余字段（如 autoClassifyWithCredits）直接忽略，下次保存时也不再写回
  const settings: Settings = { ...DEFAULTS, engine: normalizeEngine(raw.engine) };
  if (raw.byok) settings.byok = raw.byok;
  if (raw.byokSaved) settings.byokSaved = raw.byokSaved;
  return settings;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ [KEY]: next });
  return next;
}
