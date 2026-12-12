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
  /** 降级过程中失败的引擎及原因（给用户看「本地模型失败，已改用你的 API Key」） */
  fallbacks: Fallback[];
}

/** 没有可用的引擎。statuses 是三档各自的状态，界面据此逐条说明并引导去设置 */
export class NoEngineError extends Error {
  /** 每一档为什么用不了，供界面逐条显示并引导用户去设置 */
  readonly statuses: EngineStatus[];

  constructor(statuses: EngineStatus[], locked?: EngineId) {
    super(
      locked
        ? `已指定使用「${ENGINE_LABELS[locked]}」，但它现在不可用`
        : '没有可用的模型引擎，请先在设置里配置一种',
    );
    this.name = 'NoEngineError';
    this.statuses = statuses;
  }
}

const FREE_ENGINES: readonly EngineId[] = ['local', 'byok'];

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

/** 列出三档的当前状态，按优先级顺序。某一档的 availability() 抛错时归为 unavailable，不向上抛 */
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

interface Plan {
  order: EngineId[];
  statuses: EngineStatus[];
  locked?: EngineId;
}

// 每次都重新读 settings 和 availability：用户可能刚在设置页改过，缓存会导致用错引擎甚至误扣积分
async function plan(engines: EngineSet): Promise<Plan> {
  const [settings, statuses] = await Promise.all([getSettings(), listEngines(engines)]);
  const ready = new Set(statuses.filter((s) => s.availability.state === 'ready').map((s) => s.id));

  if (settings.engine !== 'auto') {
    const locked = settings.engine;
    return { order: ready.has(locked) ? [locked] : [], statuses, locked };
  }

  // 红线 6：积分档只在两档免费引擎都不可用时才进入候选，
  // 这样它永远不会成为免费引擎运行失败后的降级目标，用户不会在不知情时被扣积分
  const anyFreeReady = FREE_ENGINES.some((id) => ready.has(id));
  const order = ENGINE_ORDER.filter((id) => ready.has(id) && (id !== 'cloud' || !anyFreeReady));
  return { order, statuses };
}

/**
 * 按当前设置算出这次会用哪些引擎、按什么顺序尝试。不发模型请求。
 * 界面在用户点「开始」之前用它显示「将使用：xxx」，用到积分档时要标明。
 */
export async function planEngines(engines: EngineSet): Promise<{ order: EngineId[]; statuses: EngineStatus[] }> {
  const { order, statuses } = await plan(engines);
  return { order, statuses };
}

/** 实际要用的引擎和用户在界面上确认过的不一致 */
export class EngineChangedError extends Error {
  constructor(readonly engineId: EngineId) {
    super(`可用的引擎发生了变化，这次会用到「${ENGINE_LABELS[engineId]}」，请重新确认后再开始`);
    this.name = 'EngineChangedError';
  }
}

/** 自动模式下全部失败时，最后一个错误上会挂这个字段，记录前面每一档为什么失败 */
export function fallbacksOf(err: unknown): Fallback[] {
  if (typeof err === 'object' && err !== null && Array.isArray((err as { fallbacks?: unknown }).fallbacks)) {
    return (err as { fallbacks: Fallback[] }).fallbacks;
  }
  return [];
}

/**
 * 把候选里的免费引擎按 prefer 的先后重排，其余位置不动。只影响两档免费引擎之间谁先试：
 * 候选里有哪些引擎仍由 plan() 决定，积分档不会因此进入候选，也不会被排到前面（红线 6）。
 */
export function preferFree(order: EngineId[], prefer?: EngineId[]): EngineId[] {
  if (!prefer) return order;
  const rank = (id: EngineId) => (prefer.includes(id) ? prefer.indexOf(id) : prefer.length);
  const free = order.filter((id) => FREE_ENGINES.includes(id)).sort((a, b) => rank(a) - rank(b));
  let i = 0;
  return order.map((id) => (FREE_ENGINES.includes(id) ? free[i++] : id));
}

async function run<T>(
  engines: EngineSet,
  call: (engine: Engine) => Promise<T>,
  signal?: AbortSignal,
  confirmed?: EngineId[],
  exclude?: EngineId[],
  prefer?: EngineId[],
): Promise<RunResult<T>> {
  if (signal?.aborted) throw abortError(signal);
  const planned = await plan(engines);
  const { statuses, locked } = planned;
  // exclude：调用方明确不允许用的引擎（如后台自动推荐默认不允许积分档），直接从候选里去掉
  const order = preferFree(exclude ? planned.order.filter((id) => !exclude.includes(id)) : planned.order, prefer);
  if (order.length === 0) throw new NoEngineError(statuses, locked);
  // 界面让用户确认过「将使用哪些引擎」之后，状态可能又变了（例如本地模型变得不可用、轮到积分档）。
  // 实际要用的引擎超出确认范围时拒绝运行，让界面重新展示并确认
  const unconfirmed = confirmed ? order.find((id) => !confirmed.includes(id)) : undefined;
  if (unconfirmed) throw new EngineChangedError(unconfirmed);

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
  /** 不允许使用的引擎。后台自动推荐没有逐次确认，默认把积分档排除在外 */
  exclude?: EngineId[],
): Promise<RunResult<Suggestion>> {
  // ModelProvider.classify 不接收 signal，这里只用它判断中止、阻止降级
  return run(engines, (engine) => engine.classify(input), signal, undefined, exclude);
}

export function organizeWith(
  engines: EngineSet,
  input: OrganizeInput,
  options?: OrganizeOptions,
  /** 用户在界面上确认过的引擎（planEngines 返回的 order）。实际要用的超出这个范围就抛 EngineChangedError */
  confirmed?: EngineId[],
  /** 两档免费引擎之间先试哪个；不传就是默认的 本地 → 自己的 Key。见 preferFree */
  prefer?: EngineId[],
): Promise<RunResult<OrganizePlan>> {
  // 降级粒度是整次调用：换引擎时从头整理，不拼接两个引擎的半截结果
  return run(engines, (engine) => engine.organize(input, options), options?.signal, confirmed, undefined, prefer);
}
