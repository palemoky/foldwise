import type { ModelProvider } from '@sb/shared';

/** 两档引擎，数组顺序就是自动选择时的优先级：自己的 Key 又快又准，本地模型兜底 */
export const ENGINE_ORDER = ['byok', 'local'] as const;
export type EngineId = (typeof ENGINE_ORDER)[number];

export const ENGINE_LABELS: Record<EngineId, string> = {
  byok: '自己的 API Key',
  local: 'Chrome 本地模型',
};

export type Availability =
  /** 现在就能用 */
  | { state: 'ready' }
  /** 用户做一步设置就能用（下载模型、填 Key）。reason 是给用户看的一句话 */
  | { state: 'needs-setup'; reason: string }
  /** 这台设备或这个浏览器用不了 */
  | { state: 'unavailable'; reason: string };

export interface Engine extends ModelProvider {
  readonly id: EngineId;
  availability(): Promise<Availability>;
}
