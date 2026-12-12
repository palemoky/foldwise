import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrganizeInput, OrganizeOptions, OrganizePlan, Suggestion } from '@sb/shared';
import { EngineError } from '../src/ai/errors';
import {
  classifyWith,
  fallbacksOf,
  listEngines,
  NoEngineError,
  organizeWith,
  preferFree,
  planEngines,
} from '../src/ai/resolve';
import type { EngineSet } from '../src/ai/resolve';
import type { Settings } from '../src/ai/settings';
import type { Availability, Engine, EngineId } from '../src/ai/types';

type Mode = 'ok' | 'fail' | 'abort';

interface FakeEngine extends Engine {
  avail: Availability | 'throw';
  mode: Mode;
  calls: { classify: number; organize: number; availability: number };
  lastOrganizeOptions?: OrganizeOptions;
}

const READY: Availability = { state: 'ready' };
const SETUP: Availability = { state: 'needs-setup', reason: '去设置' };
const NOPE: Availability = { state: 'unavailable', reason: '不支持' };

function fake(id: EngineId, avail: Availability | 'throw', mode: Mode = 'ok'): FakeEngine {
  const e: FakeEngine = {
    id,
    avail,
    mode,
    calls: { classify: 0, organize: 0, availability: 0 },
    async availability() {
      e.calls.availability++;
      if (e.avail === 'throw') throw new Error('检测炸了');
      return e.avail;
    },
    async classify(): Promise<Suggestion> {
      e.calls.classify++;
      return act(e, { folderId: id });
    },
    async organize(_input: OrganizeInput, options?: OrganizeOptions): Promise<OrganizePlan> {
      e.calls.organize++;
      e.lastOrganizeOptions = options;
      return act(e, { createFolders: [], moves: [{ bookmarkId: id, toFolderId: '1' }] });
    },
  };
  return e;
}

function act<T>(e: FakeEngine, value: T): T {
  if (e.mode === 'fail') throw new EngineError(`${e.id} 坏了`, e.id);
  if (e.mode === 'abort') throw new DOMException('aborted', 'AbortError');
  return value;
}

function set(
  local: Availability | 'throw',
  byok: Availability | 'throw',
  cloud: Availability | 'throw',
  modes: Partial<Record<EngineId, Mode>> = {},
) {
  return {
    local: fake('local', local, modes.local),
    byok: fake('byok', byok, modes.byok),
    cloud: fake('cloud', cloud, modes.cloud),
  } satisfies EngineSet;
}

const modelCalls = (e: FakeEngine) => e.calls.classify + e.calls.organize;

let store: Record<string, unknown>;
function useSettings(s: Partial<Settings>) {
  store.settings = s;
}

beforeEach(() => {
  store = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => void Object.assign(store, o),
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const classifyInput = { title: 't', url: 'https://a.test/', folderTree: [{ id: '1', title: 'Work' }] };
const organizeInput: OrganizeInput = { bookmarks: [{ id: 'b1', title: 't', url: 'https://a.test/' }], folderTree: [] };

describe('自动模式', () => {
  beforeEach(() => useSettings({ engine: 'auto' }));

  it('local ready → 用 local，其余都不调用', async () => {
    const e = set(READY, READY, READY);
    const r = await classifyWith(e, classifyInput);
    expect(r).toEqual({ value: { folderId: 'local' }, engineId: 'local', fallbacks: [] });
    expect(modelCalls(e.byok)).toBe(0);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('local 不 ready、byok ready → 用 byok', async () => {
    const e = set(SETUP, READY, READY);
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('byok');
    expect(modelCalls(e.local)).toBe(0);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('local、byok 都不 ready、cloud ready → 用 cloud', async () => {
    const e = set(NOPE, SETUP, READY);
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('cloud');
    expect(r.fallbacks).toEqual([]);
    expect(e.cloud.calls.organize).toBe(1);
  });

  it('local 失败、byok ready → 降到 byok，fallbacks 记录 local', async () => {
    const e = set(READY, READY, READY, { local: 'fail' });
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('byok');
    expect(r.value).toEqual({ folderId: 'byok' });
    expect(r.fallbacks).toEqual([{ engineId: 'local', error: 'local 坏了' }]);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('红线 6：local 失败、byok 不 ready、cloud ready → 抛错且绝不调用 cloud', async () => {
    const e = set(READY, SETUP, READY, { local: 'fail' });
    await expect(classifyWith(e, classifyInput)).rejects.toThrow('local 坏了');
    await expect(organizeWith(e, organizeInput)).rejects.toThrow('local 坏了');
    expect(e.cloud.calls.classify).toBe(0);
    expect(e.cloud.calls.organize).toBe(0);
  });

  it('byok 失败、local 不 ready、cloud ready → 抛错，cloud 未被调用', async () => {
    const e = set(NOPE, READY, READY, { byok: 'fail' });
    const err = await organizeWith(e, organizeInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).engine).toBe('byok');
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('local、byok 都失败 → 抛最后一个错误，前面的失败挂在错误上', async () => {
    const e = set(READY, READY, READY, { local: 'fail', byok: 'fail' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toBe('byok 坏了');
    expect(fallbacksOf(err)).toEqual([{ engineId: 'local', error: 'local 坏了' }]);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('三档都不 ready → NoEngineError，statuses 三条且按优先级排列', async () => {
    const e = set(NOPE, SETUP, SETUP);
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(NoEngineError);
    const statuses = (err as NoEngineError).statuses;
    expect(statuses.map((s) => s.id)).toEqual(['local', 'byok', 'cloud']);
    expect(statuses[0].availability).toEqual(NOPE);
    expect(statuses[1].availability).toEqual(SETUP);
    expect(statuses[2].label).toBe('账户积分');
    expect(modelCalls(e.local) + modelCalls(e.byok) + modelCalls(e.cloud)).toBe(0);
  });

  it('某一档 availability() 抛错 → 视为 unavailable，其余正常', async () => {
    const e = set('throw', READY, READY);
    const statuses = await listEngines(e);
    expect(statuses[0].availability.state).toBe('unavailable');
    expect(statuses[1].availability.state).toBe('ready');
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('byok');
  });

  it('每次调用都重新读设置和 availability', async () => {
    const e = set(READY, READY, READY);
    expect((await classifyWith(e, classifyInput)).engineId).toBe('local');
    e.local.avail = SETUP;
    expect((await classifyWith(e, classifyInput)).engineId).toBe('byok');
    useSettings({ engine: 'cloud' });
    expect((await classifyWith(e, classifyInput)).engineId).toBe('cloud');
  });
});

describe('手动锁定', () => {
  it('锁定 byok：失败原样抛出，不降级', async () => {
    useSettings({ engine: 'byok' });
    const e = set(READY, READY, READY, { byok: 'fail' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toBe('byok 坏了');
    expect(modelCalls(e.local)).toBe(0);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('锁定 byok：byok 不 ready → NoEngineError，即使别的档 ready', async () => {
    useSettings({ engine: 'byok' });
    const e = set(READY, SETUP, READY);
    const err = await organizeWith(e, organizeInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(NoEngineError);
    expect((err as NoEngineError).statuses).toHaveLength(3);
    expect(modelCalls(e.local) + modelCalls(e.cloud)).toBe(0);
  });

  it('锁定 cloud：cloud ready → 用 cloud，即使 local 也 ready', async () => {
    useSettings({ engine: 'cloud' });
    const e = set(READY, READY, READY);
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('cloud');
    expect(modelCalls(e.local)).toBe(0);
  });
});

describe('中止', () => {
  beforeEach(() => useSettings({ engine: 'auto' }));

  it('引擎抛 AbortError → 原样抛出，不降级', async () => {
    const e = set(READY, READY, READY, { local: 'abort' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect((err as DOMException).name).toBe('AbortError');
    expect(fallbacksOf(err)).toEqual([]);
    expect(modelCalls(e.byok)).toBe(0);
  });

  it('signal 已中止时引擎报普通错误 → 也不降级', async () => {
    const ctrl = new AbortController();
    const e = set(READY, READY, READY);
    e.local.organize = async () => {
      e.local.calls.organize++;
      ctrl.abort();
      throw new EngineError('中途断了', 'local');
    };
    await expect(organizeWith(e, organizeInput, { signal: ctrl.signal })).rejects.toThrow('中途断了');
    expect(modelCalls(e.byok)).toBe(0);
  });

  it('调用前已中止 → 不调用任何引擎', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const e = set(READY, READY, READY);
    await expect(organizeWith(e, organizeInput, { signal: ctrl.signal })).rejects.toBeDefined();
    expect(modelCalls(e.local) + modelCalls(e.byok) + modelCalls(e.cloud)).toBe(0);
  });
});

describe('planEngines', () => {
  const cases: [string, Settings['engine'], ReturnType<typeof set>, EngineId[]][] = [
    ['自动，全 ready：cloud 不进 order', 'auto', set(READY, READY, READY), ['local', 'byok']],
    ['自动，只有 local ready', 'auto', set(READY, SETUP, READY), ['local']],
    ['自动，只有 byok ready', 'auto', set(NOPE, READY, READY), ['byok']],
    ['自动，免费档都不 ready', 'auto', set(NOPE, SETUP, READY), ['cloud']],
    ['自动，全都不 ready', 'auto', set(NOPE, SETUP, SETUP), []],
    ['自动，local 检测抛错', 'auto', set('throw', SETUP, READY), ['cloud']],
    ['锁定 cloud', 'cloud', set(READY, READY, READY), ['cloud']],
    ['锁定 local 但不 ready', 'local', set(NOPE, READY, READY), []],
  ];
  for (const [name, engine, e, order] of cases) {
    it(name, async () => {
      useSettings({ engine });
      const p = await planEngines(e);
      expect(p.order).toEqual(order);
      expect(p.statuses.map((s) => s.id)).toEqual(['local', 'byok', 'cloud']);
      expect(modelCalls(e.local) + modelCalls(e.byok) + modelCalls(e.cloud)).toBe(0);
    });
  }

  it('没存过设置时按自动处理', async () => {
    const p = await planEngines(set(READY, READY, READY));
    expect(p.order).toEqual(['local', 'byok']);
  });
});

describe('organizeWith 参数透传', () => {
  it('batchSize、onProgress、signal 原样传给引擎；降级后的引擎也收到', async () => {
    useSettings({ engine: 'auto' });
    const e = set(READY, READY, SETUP, { local: 'fail' });
    const ctrl = new AbortController();
    const onProgress = vi.fn();
    const options: OrganizeOptions = { batchSize: 7, onProgress, signal: ctrl.signal };
    const r = await organizeWith(e, organizeInput, options);
    expect(r.engineId).toBe('byok');
    expect(e.local.lastOrganizeOptions).toBe(options);
    expect(e.byok.lastOrganizeOptions).toBe(options);
  });
});

describe('prefer：两档免费引擎之间先试哪个', () => {
  it('不传 prefer：本地 → 自己的 Key（默认顺序不变）', async () => {
    const e = set(READY, READY, READY);
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('local');
    expect(e.byok.calls.organize).toBe(0);
  });

  it('prefer byok：两档都 ready 时先用自己的 Key，本地模型不被调用', async () => {
    const e = set(READY, READY, READY);
    const r = await organizeWith(e, organizeInput, undefined, undefined, ['byok', 'local']);
    expect(r.engineId).toBe('byok');
    expect(modelCalls(e.local)).toBe(0);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('prefer byok：自己的 Key 失败时降级到本地模型，不到积分档', async () => {
    const e = set(READY, READY, READY, { byok: 'fail' });
    const r = await organizeWith(e, organizeInput, undefined, undefined, ['byok', 'local']);
    expect(r.engineId).toBe('local');
    expect(r.fallbacks.map((f) => f.engineId)).toEqual(['byok']);
    expect(modelCalls(e.cloud)).toBe(0);
  });

  it('prefer byok：自己的 Key 没设置好时用本地模型', async () => {
    const e = set(READY, SETUP, READY);
    const r = await organizeWith(e, organizeInput, undefined, undefined, ['byok', 'local']);
    expect(r.engineId).toBe('local');
  });

  it('prefer 里写了积分档也不会把它排到前面或加进候选', async () => {
    const e = set(READY, READY, READY);
    const r = await organizeWith(e, organizeInput, undefined, undefined, ['cloud', 'byok']);
    expect(r.engineId).toBe('byok');
    expect(modelCalls(e.cloud)).toBe(0);
    expect(preferFree(['cloud'], ['byok', 'local'])).toEqual(['cloud']);
    expect(preferFree(['local', 'byok'], ['cloud', 'byok'])).toEqual(['byok', 'local']);
  });

  it('设置里锁定本地模型时，prefer 不改变选择', async () => {
    useSettings({ engine: 'local' });
    const e = set(READY, READY, READY);
    const r = await organizeWith(e, organizeInput, undefined, undefined, ['byok', 'local']);
    expect(r.engineId).toBe('local');
    expect(modelCalls(e.byok)).toBe(0);
  });
});
