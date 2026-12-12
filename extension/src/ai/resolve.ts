import type { ClassifyInput, OrganizeInput, OrganizeOptions, OrganizePlan, Suggestion } from '@sb/shared';
import { getSettings } from './settings';
import { ENGINE_LABELS, ENGINE_ORDER } from './types';
import type { Availability, Engine, EngineId } from './types';

export type EngineSet = Record<EngineId, Engine>;

export interface EngineStatus {
  id: EngineId;
  label: string;
  availability: Availability;
}

export interface Fallback {
  engineId: EngineId;
  error: string;
}

export interface RunResult<T> {
  value: T;
  engineId: EngineId;
  /** 降级过程中失败的引擎及原因（给用户看「自己的 API Key 失败，已改用本地模型」） */
  fallbacks: Fallback[];
}

/** 没有可用的引擎。statuses 是每一档各自的状态，界面据此逐条说明并引导去设置 */
export class NoEngineError extends Error {
  /** 每一档为什么用不了，供界面逐条显示并引导用户去设置 */
  readonly statuses: EngineStatus[];

  constructor(statuses: EngineStatus[], locked?: EngineId) {
    super(
      locked
        ? `已指定使用「${ENGINE_LABELS[locked]}」，但它现在不可用`
        : '没有可用的模型引擎，请先在设置里填写 API Key 或下载 Chrome 本地模型',
    );
    this.name = 'NoEngineError';
    this.statuses = statuses;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  // fetch / LanguageModel 被中止时抛的是 DOMException，在部分运行时里不是 Error 的实例，只能看 name
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('已取消', 'AbortError');
}

/** 列出每一档的当前状态，按优先级顺序。某一档的 availability() 抛错时归为 unavailable，不向上抛 */
export async function listEngines(engines: EngineSet): Promise<EngineStatus[]> {
  return Promise.all(
    ENGINE_ORDER.map(async (id): Promise<EngineStatus> => {
      let availability: Availability;
      try {
        availability = await engines[id].availability();
      } catch (err) {
        // 一档检测出错不该让整个选择流程挂掉，当它用不了即可
        availability = { state: 'unavailable', reason: `检测失败：${messageOf(err)}` };
      }
      return { id, label: ENGINE_LABELS[id], availability };
    }),
  );
}

export interface EnginePlan {
  order: EngineId[];
  statuses: EngineStatus[];
  /** 设置里锁定的那一档；自动模式下没有 */
  locked?: EngineId;
}

// 每次都重新读 settings 和 availability：用户可能刚在设置页改过，缓存会导致用错引擎
async function plan(engines: EngineSet): Promise<EnginePlan> {
  const [settings, statuses] = await Promise.all([getSettings(), listEngines(engines)]);
  const ready = new Set(statuses.filter((s) => s.availability.state === 'ready').map((s) => s.id));

  if (settings.engine !== 'auto') {
    const locked = settings.engine;
    return { order: ready.has(locked) ? [locked] : [], statuses, locked };
  }
  return { order: ENGINE_ORDER.filter((id) => ready.has(id)), statuses };
}

/**
 * 按当前设置算出这次会用哪些引擎、按什么顺序尝试。不发模型请求。
 * 界面在用户点「开始」之前用它显示「将使用：xxx；失败时改用 yyy」。
 */
export function planEngines(engines: EngineSet): Promise<EnginePlan> {
  return plan(engines);
}

/** 自动模式下全部失败时，最后一个错误上会挂这个字段，记录前面每一档为什么失败 */
export function fallbacksOf(err: unknown): Fallback[] {
  if (typeof err === 'object' && err !== null && Array.isArray((err as { fallbacks?: unknown }).fallbacks)) {
    return (err as { fallbacks: Fallback[] }).fallbacks;
  }
  return [];
}

async function run<T>(
  engines: EngineSet,
  call: (engine: Engine) => Promise<T>,
  signal?: AbortSignal,
): Promise<RunResult<T>> {
  if (signal?.aborted) throw abortError(signal);
  const { order, statuses, locked } = await plan(engines);
  if (order.length === 0) throw new NoEngineError(statuses, locked);

  // 锁定模式不降级：用户明确选了这一档，失败就让他看到这一档的原始错误
  if (locked) {
    const value = await call(engines[locked]);
    return { value, engineId: locked, fallbacks: [] };
  }

  const fallbacks: Fallback[] = [];
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    if (signal?.aborted) throw abortError(signal);
    try {
      const value = await call(engines[id]);
      return { value, engineId: id, fallbacks };
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      if (i === order.length - 1) {
        // 原样抛出最后一个错误（保留 EngineError 的类型和状态码），前面的失败挂在上面供界面展示
        if (typeof err === 'object' && err !== null) {
          try {
            Object.defineProperty(err, 'fallbacks', { value: fallbacks, configurable: true, enumerable: false });
          } catch {
            // 冻结的错误对象挂不上就算了，不影响抛出
          }
        }
        throw err;
      }
      fallbacks.push({ engineId: id, error: messageOf(err) });
    }
  }
  // order 非空时循环一定会 return 或 throw，这里只为让类型检查通过
  throw new NoEngineError(statuses);
}

export function classifyWith(
  engines: EngineSet,
  input: ClassifyInput,
  signal?: AbortSignal,
): Promise<RunResult<Suggestion>> {
  // ModelProvider.classify 不接收 signal，这里只用它判断中止、阻止降级
  return run(engines, (engine) => engine.classify(input), signal);
}

export function organizeWith(
  engines: EngineSet,
  input: OrganizeInput,
  options?: OrganizeOptions,
): Promise<RunResult<OrganizePlan>> {
  // 降级粒度是整次调用：换引擎时从头整理，不拼接两个引擎的半截结果
  return run(engines, (engine) => engine.organize(input, options), options?.signal);
}
