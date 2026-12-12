import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrganizeInput, OrganizeOptions, OrganizePlan, Suggestion } from '@sb/shared';
import { EngineError } from '../src/ai/errors';
import {
  classifyWith,
  fallbacksOf,
  listEngines,
  NoEngineError,
  organizeWith,
  planEngines,
} from '../src/ai/resolve';
import type { EngineSet } from '../src/ai/resolve';
import { getSettings, saveSettings, type Settings } from '../src/ai/settings';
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

/** 参数顺序和优先级一致：先自己的 Key，再本地模型 */
function set(byok: Availability | 'throw', local: Availability | 'throw', modes: Partial<Record<EngineId, Mode>> = {}) {
  return {
    byok: fake('byok', byok, modes.byok),
    local: fake('local', local, modes.local),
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

  it('byok ready → 用 byok，本地模型不被调用', async () => {
    const e = set(READY, READY);
    const r = await classifyWith(e, classifyInput);
    expect(r).toEqual({ value: { folderId: 'byok' }, engineId: 'byok', fallbacks: [] });
    expect(modelCalls(e.local)).toBe(0);
  });

  it('byok 没设置好、local ready → 用 local', async () => {
    const e = set(SETUP, READY);
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('local');
    expect(r.fallbacks).toEqual([]);
    expect(modelCalls(e.byok)).toBe(0);
  });

  it('byok 运行失败 → 降到 local，fallbacks 记录 byok', async () => {
    const e = set(READY, READY, { byok: 'fail' });
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('local');
    expect(r.value).toEqual({ folderId: 'local' });
    expect(r.fallbacks).toEqual([{ engineId: 'byok', error: 'byok 坏了' }]);
  });

  it('organize 同样降级：byok 失败 → local', async () => {
    const e = set(READY, READY, { byok: 'fail' });
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('local');
    expect(r.fallbacks.map((f) => f.engineId)).toEqual(['byok']);
    expect(e.local.calls.organize).toBe(1);
  });

  it('local 失败、byok 不 ready → 原样抛出 local 的错误', async () => {
    const e = set(SETUP, READY, { local: 'fail' });
    const err = await organizeWith(e, organizeInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).engine).toBe('local');
    expect(fallbacksOf(err)).toEqual([]);
  });

  it('byok、local 都失败 → 抛最后一个错误，前面的失败挂在错误上', async () => {
    const e = set(READY, READY, { local: 'fail', byok: 'fail' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toBe('local 坏了');
    expect(fallbacksOf(err)).toEqual([{ engineId: 'byok', error: 'byok 坏了' }]);
  });

  it('两档都不可用 → NoEngineError，statuses 两条且按优先级排列', async () => {
    const e = set(SETUP, NOPE);
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(NoEngineError);
    const statuses = (err as NoEngineError).statuses;
    expect(statuses.map((s) => s.id)).toEqual(['byok', 'local']);
    expect(statuses[0].availability).toEqual(SETUP);
    expect(statuses[1].availability).toEqual(NOPE);
    expect(statuses[0].label).toBe('自己的 API Key');
    expect(statuses[1].label).toBe('Chrome 本地模型');
    expect(modelCalls(e.local) + modelCalls(e.byok)).toBe(0);
  });

  it('某一档 availability() 抛错 → 视为 unavailable，其余正常', async () => {
    const e = set('throw', READY);
    const statuses = await listEngines(e);
    expect(statuses[0].availability.state).toBe('unavailable');
    expect(statuses[1].availability.state).toBe('ready');
    const r = await classifyWith(e, classifyInput);
    expect(r.engineId).toBe('local');
  });

  it('每次调用都重新读设置和 availability', async () => {
    const e = set(READY, READY);
    expect((await classifyWith(e, classifyInput)).engineId).toBe('byok');
    e.byok.avail = SETUP;
    expect((await classifyWith(e, classifyInput)).engineId).toBe('local');
    e.byok.avail = READY;
    useSettings({ engine: 'local' });
    expect((await classifyWith(e, classifyInput)).engineId).toBe('local');
  });
});

describe('旧设置', () => {
  it('存储里的 engine: cloud 当作自动：byok ready 时用 byok', async () => {
    store.settings = { engine: 'cloud' };
    const e = set(READY, READY);
    expect((await classifyWith(e, classifyInput)).engineId).toBe('byok');
    expect((await planEngines(e)).order).toEqual(['byok', 'local']);
  });

  it('存储里的 engine: cloud 当作自动：byok 失败时照常降到 local', async () => {
    store.settings = { engine: 'cloud' };
    const e = set(READY, READY, { byok: 'fail' });
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('local');
    expect(r.fallbacks.map((f) => f.engineId)).toEqual(['byok']);
  });

  it('旧版本留下的多余字段被忽略，不报错', async () => {
    store.settings = { engine: 'cloud', autoClassifyWithCredits: true };
    const settings = await getSettings();
    expect(settings).toEqual({ engine: 'auto' });
    expect((await planEngines(set(SETUP, READY))).order).toEqual(['local']);
  });

  it('保存设置时不再写回已去掉的字段', async () => {
    store.settings = { engine: 'cloud', autoClassifyWithCredits: true, byok: { baseUrl: 'u', apiKey: 'k', model: 'm' } };
    await saveSettings({ engine: 'byok' });
    expect(store.settings).toEqual({ engine: 'byok', byok: { baseUrl: 'u', apiKey: 'k', model: 'm' } });
  });
});

describe('手动锁定', () => {
  it('锁定 byok：失败原样抛出，不降级到 local', async () => {
    useSettings({ engine: 'byok' });
    const e = set(READY, READY, { byok: 'fail' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as Error).message).toBe('byok 坏了');
    expect(fallbacksOf(err)).toEqual([]);
    expect(modelCalls(e.local)).toBe(0);
  });

  it('锁定 byok：byok 不 ready → NoEngineError，即使 local ready', async () => {
    useSettings({ engine: 'byok' });
    const e = set(SETUP, READY);
    const err = await organizeWith(e, organizeInput).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(NoEngineError);
    expect((err as NoEngineError).statuses).toHaveLength(2);
    expect((err as Error).message).toContain('自己的 API Key');
    expect(modelCalls(e.local)).toBe(0);
  });

  it('锁定 local：即使 byok ready 也只用 local', async () => {
    useSettings({ engine: 'local' });
    const e = set(READY, READY);
    const r = await organizeWith(e, organizeInput);
    expect(r.engineId).toBe('local');
    expect(modelCalls(e.byok)).toBe(0);
  });

  it('锁定 local：失败原样抛出，不降级到 byok', async () => {
    useSettings({ engine: 'local' });
    const e = set(READY, READY, { local: 'fail' });
    await expect(organizeWith(e, organizeInput)).rejects.toThrow('local 坏了');
    expect(modelCalls(e.byok)).toBe(0);
  });
});

describe('中止', () => {
  beforeEach(() => useSettings({ engine: 'auto' }));

  it('引擎抛 AbortError → 原样抛出，不降级', async () => {
    const e = set(READY, READY, { byok: 'abort' });
    const err = await classifyWith(e, classifyInput).catch((x: unknown) => x);
    expect((err as DOMException).name).toBe('AbortError');
    expect(fallbacksOf(err)).toEqual([]);
    expect(modelCalls(e.local)).toBe(0);
  });

  it('signal 已中止时引擎报普通错误 → 也不降级', async () => {
    const ctrl = new AbortController();
    const e = set(READY, READY);
    e.byok.organize = async () => {
      e.byok.calls.organize++;
      ctrl.abort();
      throw new EngineError('中途断了', 'byok');
    };
    await expect(organizeWith(e, organizeInput, { signal: ctrl.signal })).rejects.toThrow('中途断了');
    expect(modelCalls(e.local)).toBe(0);
  });

  it('调用前已中止 → 不调用任何引擎', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const e = set(READY, READY);
    await expect(organizeWith(e, organizeInput, { signal: ctrl.signal })).rejects.toBeDefined();
    expect(modelCalls(e.local) + modelCalls(e.byok)).toBe(0);
  });
});

describe('planEngines', () => {
  const cases: [string, Settings['engine'], ReturnType<typeof set>, EngineId[]][] = [
    ['自动，全 ready：先 Key 后本地', 'auto', set(READY, READY), ['byok', 'local']],
    ['自动，只有 byok ready', 'auto', set(READY, NOPE), ['byok']],
    ['自动，只有 local ready', 'auto', set(SETUP, READY), ['local']],
    ['自动，全都不 ready', 'auto', set(SETUP, NOPE), []],
    ['自动，byok 检测抛错', 'auto', set('throw', READY), ['local']],
    ['锁定 byok', 'byok', set(READY, READY), ['byok']],
    ['锁定 local 但不 ready', 'local', set(READY, NOPE), []],
  ];
  for (const [name, engine, e, order] of cases) {
    it(name, async () => {
      useSettings({ engine });
      const p = await planEngines(e);
      expect(p.order).toEqual(order);
      expect(p.statuses.map((s) => s.id)).toEqual(['byok', 'local']);
      expect(p.locked).toBe(engine === 'auto' ? undefined : engine);
      expect(modelCalls(e.local) + modelCalls(e.byok)).toBe(0);
    });
  }

  it('没存过设置时按自动处理', async () => {
    const p = await planEngines(set(READY, READY));
    expect(p.order).toEqual(['byok', 'local']);
  });
});

describe('organizeWith 参数透传', () => {
  it('batchSize、onProgress、signal 原样传给引擎；降级后的引擎也收到', async () => {
    useSettings({ engine: 'auto' });
    const e = set(READY, READY, { byok: 'fail' });
    const ctrl = new AbortController();
    const onProgress = vi.fn();
    const options: OrganizeOptions = { batchSize: 7, onProgress, signal: ctrl.signal };
    const r = await organizeWith(e, organizeInput, options);
    expect(r.engineId).toBe('local');
    expect(e.byok.lastOrganizeOptions).toBe(options);
    expect(e.local.lastOrganizeOptions).toBe(options);
  });
});
