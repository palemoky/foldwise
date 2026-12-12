import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyWith, EngineChangedError, NoEngineError, organizeWith, type EngineSet } from '../src/ai/resolve';
import type { Availability, Engine, EngineId } from '../src/ai/types';

const READY: Availability = { state: 'ready' };
const OFF: Availability = { state: 'needs-setup', reason: 'x' };

function fake(id: EngineId, availability: Availability): Engine & { organize: ReturnType<typeof vi.fn> } {
  return {
    id,
    availability: async () => availability,
    classify: vi.fn(async () => ({})),
    organize: vi.fn(async () => ({ createFolders: [], moves: [] })),
  };
}

beforeEach(() => {
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}), set: async () => {} } } });
});

const input = { bookmarks: [], folderTree: [] };

describe('organizeWith 的 confirmed 参数', () => {
  it('用户确认的是本地，运行时只剩积分档可用：拒绝运行，积分档不被调用', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', OFF), cloud: fake('cloud', READY) };
    await expect(organizeWith(engines, input, undefined, ['local'])).rejects.toBeInstanceOf(EngineChangedError);
    expect(engines.cloud.organize).not.toHaveBeenCalled();
  });

  it('实际要用的引擎都在确认范围内：正常运行', async () => {
    const engines: EngineSet = { local: fake('local', READY), byok: fake('byok', READY), cloud: fake('cloud', READY) };
    const res = await organizeWith(engines, input, undefined, ['local', 'byok']);
    expect(res.engineId).toBe('local');
  });

  it('确认范围比实际多（某一档后来不可用了）：照常运行', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', READY), cloud: fake('cloud', OFF) };
    const res = await organizeWith(engines, input, undefined, ['local', 'byok']);
    expect(res.engineId).toBe('byok');
  });

  it('不传 confirmed：行为不变', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', OFF), cloud: fake('cloud', READY) };
    expect((await organizeWith(engines, input)).engineId).toBe('cloud');
  });
});

describe('classifyWith 的 exclude 参数（后台自动推荐默认排除积分档）', () => {
  const cinput = { title: 't', url: 'https://a.test/', folderTree: [] };

  it('只有积分档可用且被排除：NoEngineError，积分档不被调用', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', OFF), cloud: fake('cloud', READY) };
    await expect(classifyWith(engines, cinput, undefined, ['cloud'])).rejects.toBeInstanceOf(NoEngineError);
    expect(engines.cloud.classify).not.toHaveBeenCalled();
  });

  it('锁定积分档但被排除：同样不调用', async () => {
    vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ settings: { engine: 'cloud' } }), set: async () => {} } } });
    const engines: EngineSet = { local: fake('local', READY), byok: fake('byok', OFF), cloud: fake('cloud', READY) };
    await expect(classifyWith(engines, cinput, undefined, ['cloud'])).rejects.toBeInstanceOf(NoEngineError);
    expect(engines.cloud.classify).not.toHaveBeenCalled();
    expect(engines.local.classify).not.toHaveBeenCalled();
  });

  it('免费档可用时排除积分档不影响结果', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', READY), cloud: fake('cloud', READY) };
    expect((await classifyWith(engines, cinput, undefined, ['cloud'])).engineId).toBe('byok');
  });

  it('不排除时只剩积分档就用积分档', async () => {
    const engines: EngineSet = { local: fake('local', OFF), byok: fake('byok', OFF), cloud: fake('cloud', READY) };
    expect((await classifyWith(engines, cinput)).engineId).toBe('cloud');
  });
});
