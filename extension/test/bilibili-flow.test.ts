import { candidateFolders } from '@sb/shared';
import type { OrganizeInput, OrganizePlan } from '@sb/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoEngineError, type EngineSet } from '../src/ai/resolve';
import type { Availability, Engine, EngineId } from '../src/ai/types';
import { createBiliClient } from '../src/bilibili/api';
import {
  applyPreparedPlan,
  biliAccountTag,
  BiliNotLoggedInError,
  devPolicy,
  generateBiliPlan,
  listSelectableFolders,
  policyForMode,
  productionPolicy,
  undoLastBiliPlan,
  type BiliFlowDeps,
  type BiliLock,
  type BiliPolicy,
  type BiliUndoStore,
  type PreparedBiliPlan,
} from '../src/bilibili/flow';
import type { BiliUndoSnapshot } from '../src/bilibili/organize';
import { fakeBiliHttp, vids, type FakeHttpFolder } from './helpers/fake-bili-http';

// ---- 注入的依赖 ----

function memoryStore(initial?: BiliUndoSnapshot) {
  let value = initial;
  const store: BiliUndoStore = {
    get: async () => value,
    set: async (s) => {
      value = s;
    },
    remove: async () => {
      value = undefined;
    },
  };
  return { store, peek: () => value };
}

const freeLock: BiliLock = async (task) => ({ busy: false, value: await task() });
const busyLock: BiliLock = async () => ({ busy: true });

function setup(
  folders: FakeHttpFolder[],
  opts: { lock?: BiliLock; snapshot?: BiliUndoSnapshot; mid?: number } = {},
) {
  const server = fakeBiliHttp(folders, { mid: opts.mid });
  const mem = memoryStore(opts.snapshot);
  const stats = { connects: 0, closes: 0 };
  const deps: BiliFlowDeps = {
    connect: async () => {
      stats.connects++;
      return {
        client: (o) =>
          createBiliClient({ ...o, fetch: server.fetch, minIntervalMs: 0, getCsrf: async () => 'csrf-secret' }),
        close: async () => {
          stats.closes++;
        },
      };
    },
    store: mem.store,
    lock: opts.lock ?? freeLock,
  };
  return { server, mem, stats, deps };
}

// ---- 假引擎 ----

type Planner = (input: OrganizeInput) => OrganizePlan;

function fakeEngines(ready: EngineId[], planner: Planner = () => ({ createFolders: [], moves: [] })) {
  const calls: Record<EngineId, number> = { byok: 0, local: 0 };
  const inputs: OrganizeInput[] = [];
  const make = (id: EngineId): Engine => ({
    id,
    availability: async (): Promise<Availability> =>
      ready.includes(id) ? { state: 'ready' } : { state: 'unavailable', reason: '不可用' },
    classify: async () => ({ folderId: '1' }),
    organize: async (input) => {
      calls[id]++;
      inputs.push(input);
      return planner(input);
    },
  });
  const engines: EngineSet = { byok: make('byok'), local: make('local') };
  return { engines, calls, inputs };
}

let settings: Record<string, unknown> = { engine: 'auto' };
beforeEach(() => {
  settings = { engine: 'auto' };
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ settings }) } } });
});
afterEach(() => vi.unstubAllGlobals());

/** 方案里每个视频按 id 决定去向 */
const assignBy =
  (assign: (videoId: number) => string | undefined, createFolders: OrganizePlan['createFolders'] = []): Planner =>
  (input) => ({
    createFolders,
    moves: input.bookmarks.flatMap((b) => {
      const to = assign(Number(b.id.split(':')[0]));
      return to === undefined ? [] : [{ bookmarkId: b.id, toFolderId: to }];
    }),
  });

const moveWrites = (server: ReturnType<typeof fakeBiliHttp>) =>
  server.writes().filter((w) => w.path === '/x/v3/fav/resource/move');

// ---- 测试 ----

describe('应用和撤销', () => {
  const folders = (): FakeHttpFolder[] => [
    { id: 1, title: '默认收藏夹', items: vids(1, 5), isDefault: true },
    { id: 2, title: '学习', items: vids(100, 3) },
    { id: 3, title: '不参与', items: vids(500, 2) },
  ];

  it('应用后撤销：每个收藏夹的视频集合与之前一致，快照键被删除，每次连接都关掉', async () => {
    const { server, mem, stats, deps } = setup(folders());
    const before = server.contents();
    const { engines } = fakeEngines(
      ['local'],
      assignBy((id) => (id < 3 ? 'n1' : id < 100 ? '2' : undefined), [{ tempId: 'n1', title: '音乐', parentId: 'bili-root' }]),
    );
    const { prepared } = await generateBiliPlan(deps, productionPolicy, engines, [1, 2]);
    expect(prepared.plan.moves).toHaveLength(5);

    const applied = await applyPreparedPlan(deps, productionPolicy, prepared);
    expect(applied).toEqual({ kind: 'done', created: 1, moved: 5, skipped: [] });
    expect(server.contents()).not.toEqual(before);
    expect(mem.peek()?.jobId).toBe(prepared.jobId);

    const undone = await undoLastBiliPlan(deps, productionPolicy);
    expect(undone).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()).toEqual(before);
    expect(mem.peek()).toBeUndefined();
    expect(stats.closes).toBe(stats.connects);
  });

  it('已有未撤销的快照时拒绝应用：一个写请求都不发，旧快照原样保留', async () => {
    const old: BiliUndoSnapshot = {
      jobId: 'old',
      createdFolderIds: [77],
      moves: [{ id: 9, type: 2, fromFolderId: 2, toFolderId: 77 }],
    };
    const { server, mem, deps } = setup(folders(), { snapshot: structuredClone(old) });
    const prepared: PreparedBiliPlan = {
      jobId: 'new',
      mid: server.mid,
      selectedIds: [1, 2],
      plan: { createFolders: [], moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 2 }] },
    };
    expect(await applyPreparedPlan(deps, productionPolicy, prepared)).toEqual({ kind: 'pending-undo' });
    expect(server.writes()).toEqual([]);
    expect(mem.peek()).toEqual(old);
  });

  it('锁被占用时应用和撤销都不发请求、不动快照', async () => {
    const snapshot: BiliUndoSnapshot = { jobId: 'j', createdFolderIds: [], moves: [{ id: 1, type: 2, fromFolderId: 1, toFolderId: 2 }] };
    const { server, mem, stats, deps } = setup(folders(), { lock: busyLock, snapshot: structuredClone(snapshot) });
    const prepared: PreparedBiliPlan = {
      jobId: 'new',
      mid: server.mid,
      selectedIds: [1, 2],
      plan: { createFolders: [], moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 2 }] },
    };
    expect(await applyPreparedPlan(deps, productionPolicy, prepared)).toEqual({ kind: 'busy' });
    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'busy' });
    expect(server.writes()).toEqual([]);
    expect(stats.connects).toBe(0);
    expect(mem.peek()).toEqual(snapshot);
  });

  it('撤销有 leftover 时快照保留', async () => {
    const { server, mem, deps } = setup(folders());
    const { engines } = fakeEngines(
      ['local'],
      assignBy((id) => (id < 3 ? 'n1' : undefined), [{ tempId: 'n1', title: '音乐', parentId: 'bili-root' }]),
    );
    const { prepared } = await generateBiliPlan(deps, productionPolicy, engines, [1, 2]);
    await applyPreparedPlan(deps, productionPolicy, prepared);
    const newId = mem.peek()!.createdFolderIds[0];
    // 用户往新建的收藏夹里放了别的视频：撤销后它不是空的，不能删
    server.folders.get(newId)!.items.push({ id: 900, type: 2, title: '别的' });

    const r = await undoLastBiliPlan(deps, productionPolicy);
    expect(r.kind).toBe('done');
    if (r.kind === 'done') {
      expect(r.leftover).toHaveLength(1);
      expect(r.leftover[0]).toContain('音乐');
    }
    expect(mem.peek()?.jobId).toBe(prepared.jobId);
    expect(server.folders.has(newId)).toBe(true);
  });

  it('中途失败：已发生的写入记在快照里，标记可撤销，撤销后集合一致', async () => {
    const { server, mem, deps } = setup(folders());
    const before = server.contents();
    const { engines } = fakeEngines(
      ['local'],
      assignBy((id) => (id < 3 ? 'n1' : id < 100 ? '2' : undefined), [{ tempId: 'n1', title: '音乐', parentId: 'bili-root' }]),
    );
    const { prepared } = await generateBiliPlan(deps, productionPolicy, engines, [1, 2]);
    server.failWrite('/x/v3/fav/resource/move');
    const r = await applyPreparedPlan(deps, productionPolicy, prepared);
    expect(r).toMatchObject({ kind: 'failed', undo: 'available' });
    if (r.kind === 'failed') expect(r.error).not.toContain('csrf-secret');
    expect(mem.peek()?.createdFolderIds).toHaveLength(1);

    server.allowWrites();
    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()).toEqual(before);
    expect(mem.peek()).toBeUndefined();
  });

  it('账号变了就拒绝应用，不写', async () => {
    const { server, deps } = setup(folders());
    const prepared: PreparedBiliPlan = {
      jobId: 'j',
      mid: server.mid + 1,
      selectedIds: [1, 2],
      plan: { createFolders: [], moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 2 }] },
    };
    expect(await applyPreparedPlan(deps, productionPolicy, prepared)).toEqual({ kind: 'account-changed' });
    expect(server.writes()).toEqual([]);
  });

  it('未登录时抛 BiliNotLoggedInError，连接照样关掉', async () => {
    const { server, stats, deps } = setup(folders());
    server.setLoggedIn(false);
    await expect(listSelectableFolders(deps, productionPolicy)).rejects.toBeInstanceOf(BiliNotLoggedInError);
    expect(stats.closes).toBe(1);
  });
});

describe('撤销时核对账号', () => {
  const musicPlan = (mid: number): PreparedBiliPlan => ({
    jobId: 'j',
    mid,
    selectedIds: [1, 2],
    plan: {
      createFolders: [{ tempId: 'n1', title: '音乐' }],
      moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 'n1' }],
    },
  });

  it('快照记的是 mid 的 SHA-256，不含明文 mid', async () => {
    const { server, mem, deps } = setup([
      { id: 1, title: '默认收藏夹', items: vids(1, 2), isDefault: true },
      { id: 2, title: '学习', items: [] },
    ]);
    await applyPreparedPlan(deps, productionPolicy, musicPlan(server.mid));
    const saved = mem.peek()!;
    expect(saved.account).toBe(await biliAccountTag(server.mid));
    expect(saved.account).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(saved)).not.toContain(String(server.mid));
  });

  it('换了账号再撤销：拒绝，一个写请求都不发，对方的同名空收藏夹和快照原样', async () => {
    // 账号 A 应用
    const a = setup([
      { id: 1, title: '默认收藏夹', items: vids(1, 2), isDefault: true },
      { id: 2, title: '学习', items: [] },
    ]);
    await applyPreparedPlan(a.deps, productionPolicy, musicPlan(a.server.mid));
    const snapshot = structuredClone(a.mem.peek()!);

    // 浏览器换成账号 B，B 有一个空的「音乐」
    const b = setup(
      [
        { id: 50, title: '默认收藏夹', items: vids(1, 2), isDefault: true },
        { id: 51, title: '音乐', items: [] },
      ],
      { snapshot: structuredClone(snapshot), mid: a.server.mid + 1 },
    );
    expect(await undoLastBiliPlan(b.deps, productionPolicy)).toEqual({ kind: 'account-changed' });
    expect(b.server.writes()).toEqual([]);
    expect(b.server.folders.has(51)).toBe(true);
    expect(b.mem.peek()).toEqual(snapshot);
  });

  it('同一账号撤销照常', async () => {
    const { server, mem, deps } = setup([
      { id: 1, title: '默认收藏夹', items: vids(1, 2), isDefault: true },
      { id: 2, title: '学习', items: [] },
    ]);
    const before = server.contents();
    await applyPreparedPlan(deps, productionPolicy, musicPlan(server.mid));
    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()).toEqual(before);
    expect(mem.peek()).toBeUndefined();
  });

  it('旧快照没有 account：照常移回，但不按标题找孤儿', async () => {
    const old: BiliUndoSnapshot = {
      jobId: 'old',
      createdFolderIds: [],
      moves: [{ id: 1, type: 2, fromFolderId: 1, toFolderId: 2 }],
      folderIdsBefore: [1, 2],
      pendingCreateTitles: ['音乐'],
    };
    const { server, mem, deps } = setup(
      [
        { id: 1, title: '默认收藏夹', items: [], isDefault: true },
        { id: 2, title: '学习', items: vids(1, 1) },
        { id: 3, title: '音乐', items: [] },
      ],
      { snapshot: old },
    );
    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()[1]).toEqual(['1:2']);
    expect(server.folders.has(3)).toBe(true);
    expect(mem.peek()).toBeUndefined();
  });
});

describe('新建被明确拒绝后，用户自己建的同名空收藏夹', () => {
  it('撤销后仍在', async () => {
    const { server, mem, deps } = setup([
      { id: 1, title: '默认收藏夹', items: vids(1, 3), isDefault: true },
      { id: 2, title: '学习', items: vids(100, 2) },
    ]);
    server.failWrite('/x/v3/fav/folder/add');
    const prepared: PreparedBiliPlan = {
      jobId: 'j',
      mid: server.mid,
      selectedIds: [1, 2],
      plan: {
        createFolders: [{ tempId: 'n1', title: '音乐' }],
        moves: [
          { video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 'n1' },
          { video: { id: 2, type: 2, title: 'v2', folderId: 1 }, toFolderId: 2 },
        ],
      },
    };
    const r = await applyPreparedPlan(deps, productionPolicy, prepared);
    expect(r).toMatchObject({ kind: 'done', created: 0, moved: 1 });
    expect(mem.peek()?.pendingCreateTitles).toEqual([]);
    server.allowWrites();
    server.folders.set(77, { title: '音乐', items: [], isDefault: false });

    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.folders.has(77)).toBe(true);
    expect(server.writes().some((w) => w.path === '/x/v3/fav/folder/del')).toBe(false);
  });
});

describe('应用失败时读不到快照', () => {
  const folders = (): FakeHttpFolder[] => [
    { id: 1, title: '默认收藏夹', items: vids(1, 3), isDefault: true },
    { id: 2, title: '学习', items: [] },
  ];
  const plan = (mid: number): PreparedBiliPlan => ({
    jobId: 'j',
    mid,
    selectedIds: [1, 2],
    plan: { createFolders: [], moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 1 }, toFolderId: 2 }] },
  });
  /** 应用前的「有没有旧快照」检查放行，之后的读取都失败 */
  const breakGetAfterFirst = (store: BiliUndoStore) => {
    let gets = 0;
    const get = store.get;
    store.get = async () => {
      if (++gets > 1) throw new Error('存储读取失败');
      return get();
    };
  };

  it('失败前可能已经写过：undo 为 unknown', async () => {
    const { server, mem, deps } = setup(folders());
    breakGetAfterFirst(mem.store);
    server.failWrite('/x/v3/fav/resource/move');
    expect(await applyPreparedPlan(deps, productionPolicy, plan(server.mid))).toMatchObject({
      kind: 'failed',
      undo: 'unknown',
    });
  });

  it('失败前什么都没写：undo 为 untouched', async () => {
    const { server, mem, deps } = setup(folders());
    breakGetAfterFirst(mem.store);
    mem.store.set = async () => {
      throw new Error('存储满了');
    };
    expect(await applyPreparedPlan(deps, productionPolicy, plan(server.mid))).toMatchObject({
      kind: 'failed',
      undo: 'untouched',
    });
    expect(server.writes()).toEqual([]);
  });
});

describe('生产策略', () => {
  const folders = (): FakeHttpFolder[] => [
    { id: 1, title: '默认收藏夹', items: vids(1, 3), isDefault: true },
    { id: 2, title: '学习', items: vids(100, 2) },
    { id: 3, title: '不参与', items: vids(500, 2) },
  ];

  it('列出全部收藏夹', async () => {
    const { deps } = setup(folders());
    expect((await listSelectableFolders(deps, productionPolicy)).map((f) => f.id)).toEqual([1, 2, 3]);
  });

  it('未勾选的收藏夹不读；默认收藏夹不是候选目标，指向它和未勾选收藏夹的移动被丢弃', async () => {
    const { server, deps } = setup(folders());
    // 模型试图把视频放进默认收藏夹（1）和没勾选的收藏夹（3）
    const { engines, inputs } = fakeEngines(['local'], assignBy((id) => (id === 1 ? '3' : id === 100 ? '1' : '2')));
    const r = await generateBiliPlan(deps, productionPolicy, engines, [1, 2]);

    expect([...server.itemReads()].sort()).toEqual([1, 2]);
    expect(candidateFolders(inputs[0].folderTree).map((f) => f.id)).toEqual(['2']);
    expect(JSON.stringify(inputs[0])).not.toContain(String(server.mid));
    const targets = r.prepared.plan.moves.map((m) => m.toFolderId);
    expect(targets).not.toContain(1);
    expect(targets).not.toContain(3);
    expect(r.prepared.plan.moves.map((m) => m.video.id).sort()).toEqual([2, 3]);
    expect(r.dropped.some((d) => d.includes('默认收藏夹'))).toBe(true);
    expect(r.prepared.selectedIds).toEqual([1, 2]);

    await applyPreparedPlan(deps, productionPolicy, r.prepared);
    for (const w of moveWrites(server)) {
      expect([w.params.src_media_id, w.params.tar_media_id]).not.toContain('3');
    }
    expect(server.contents()[3]).toEqual(['500:2', '501:2']);
  });

  it('即使方案里有未勾选的收藏夹，写客户端也拒绝写它', async () => {
    const { server, mem, deps } = setup(folders());
    const prepared: PreparedBiliPlan = {
      jobId: 'j',
      mid: server.mid,
      selectedIds: [1, 2],
      plan: { createFolders: [], moves: [{ video: { id: 100, type: 2, title: 'v100', folderId: 2 }, toFolderId: 3 }] },
    };
    const r = await applyPreparedPlan(deps, productionPolicy, prepared);
    expect(r).toMatchObject({ kind: 'failed' });
    expect(moveWrites(server)).toEqual([]);
    expect(server.contents()[3]).toEqual(['500:2', '501:2']);
    // 快照先记后做：这条被拒绝的移动也在快照里，撤销时会发现视频不在目标里而跳过
    expect(mem.peek()?.moves).toHaveLength(1);
  });

  it('新收藏夹名原样使用', async () => {
    const { server, deps } = setup(folders());
    const { engines } = fakeEngines(['local'], assignBy(() => 'n1', [{ tempId: 'n1', title: '美食', parentId: 'bili-root' }]));
    const { prepared } = await generateBiliPlan(deps, productionPolicy, engines, [2]);
    await applyPreparedPlan(deps, productionPolicy, prepared);
    expect(server.writes().find((w) => w.path === '/x/v3/fav/folder/add')?.params.title).toBe('美食');
  });
});

describe('调试策略', () => {
  const folders = (): FakeHttpFolder[] => [
    { id: 11, title: '[test]', items: vids(1, 2) },
    { id: 12, title: '[test] 学习', items: vids(100, 2) },
    { id: 13, title: '真实收藏', items: vids(500, 2) },
  ];

  it('只列出带 [test] 的收藏夹', async () => {
    const { deps } = setup(folders());
    expect((await listSelectableFolders(deps, devPolicy)).map((f) => f.id)).toEqual([11, 12]);
  });

  it('只有调试构建默认选「打散」，正式构建默认不参与', () => {
    expect(policyForMode('development').defaultRole).toBe('pile');
    expect(policyForMode('production').defaultRole).toBe('none');
  });

  it('不带 [test] 的收藏夹即使被勾选也不读、不写；新收藏夹名带 [test] 前缀；只叫 [test] 的不是候选', async () => {
    const { server, deps } = setup(folders());
    const { engines, inputs } = fakeEngines(
      ['local'],
      assignBy((id) => (id === 1 ? 'n1' : id === 2 ? '13' : undefined), [{ tempId: 'n1', title: '美食', parentId: 'bili-root' }]),
    );
    const r = await generateBiliPlan(deps, devPolicy, engines, [11, 12, 13]);
    expect([...server.itemReads()].sort()).toEqual([11, 12]);
    expect(r.prepared.selectedIds).toEqual([11, 12]);
    expect(candidateFolders(inputs[0].folderTree).map((f) => f.id)).toEqual(['12']);
    expect(inputs[0].folderTree[0].children?.map((f) => f.title)).toEqual(['学习']);
    expect(JSON.stringify(inputs[0])).not.toContain('[test]');
    expect(r.prepared.plan.createFolders.map((c) => c.title)).toEqual(['[test] 美食']);

    await applyPreparedPlan(deps, devPolicy, r.prepared);
    expect(server.writes().find((w) => w.path === '/x/v3/fav/folder/add')?.params.title).toBe('[test] 美食');
    expect(server.contents()[13]).toEqual(['500:2', '501:2']);
  });

  it('勾选集合里塞进不带 [test] 的收藏夹，写客户端仍然拒绝写它', async () => {
    const { server, deps } = setup(folders());
    const prepared: PreparedBiliPlan = {
      jobId: 'j',
      mid: server.mid,
      selectedIds: [11, 12, 13],
      plan: { createFolders: [], moves: [{ video: { id: 1, type: 2, title: 'v1', folderId: 11 }, toFolderId: 13 }] },
    };
    expect(await applyPreparedPlan(deps, devPolicy, prepared)).toMatchObject({ kind: 'failed' });
    expect(moveWrites(server)).toEqual([]);
    expect(server.contents()[13]).toEqual(['500:2', '501:2']);
  });

  it('应用后撤销：集合一致，快照删除', async () => {
    const { server, mem, deps } = setup(folders());
    const before = server.contents();
    const { engines } = fakeEngines(
      ['local'],
      assignBy((id) => (id < 100 ? 'n1' : '11'), [{ tempId: 'n1', title: '美食', parentId: 'bili-root' }]),
    );
    const { prepared } = await generateBiliPlan(deps, devPolicy, engines, [11, 12]);
    expect(await applyPreparedPlan(deps, devPolicy, prepared)).toMatchObject({ kind: 'done', created: 1 });
    expect(await undoLastBiliPlan(deps, devPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()).toEqual(before);
    expect(mem.peek()).toBeUndefined();
  });
});

describe('用户指定「打散重新归类」的收藏夹（piles）', () => {
  const folders = (): FakeHttpFolder[] => [
    { id: 2, title: '乱七八糟', items: vids(100, 3) },
    { id: 3, title: '学习', items: vids(500, 2) },
  ];

  it('不指定时：有名字的收藏夹是一个分类，里面的视频显示为已经在这个分类里', async () => {
    const { deps } = setup(folders());
    const { engines, inputs } = fakeEngines(['byok']);
    await generateBiliPlan(deps, productionPolicy, engines, [2, 3]);
    expect(candidateFolders(inputs[0].folderTree).map((f) => f.id)).toEqual(['2', '3']);
  });

  it('指定后：它不是候选目标，其余选中的收藏夹仍是分类；移进它的方案被丢弃', async () => {
    const { deps } = setup(folders());
    // 模型把 100 移进「学习」，又想把 500 塞回被打散的那个收藏夹
    const { engines, inputs } = fakeEngines(['byok'], assignBy((id) => (id === 100 ? '3' : id === 500 ? '2' : undefined)));
    const { prepared, dropped } = await generateBiliPlan(deps, productionPolicy, engines, [2, 3], { piles: [2] });
    expect(candidateFolders(inputs[0].folderTree).map((f) => f.id)).toEqual(['3']);
    expect(prepared.plan.moves.map((m) => [m.video.id, m.toFolderId])).toEqual([[100, 3]]);
    expect(dropped.some((d) => d.includes('乱七八糟'))).toBe(true);
  });

  it('只选了一个收藏夹并打散：没有现成的分类，视频进新建的收藏夹；应用后撤销恢复原状', async () => {
    const { server, deps } = setup(folders());
    const before = server.contents();
    const { engines, inputs } = fakeEngines(
      ['byok'],
      assignBy(() => 'n1', [{ tempId: 'n1', title: '音乐', parentId: 'bili-root' }]),
    );
    const { prepared } = await generateBiliPlan(deps, productionPolicy, engines, [2], { piles: [2] });
    expect(candidateFolders(inputs[0].folderTree)).toEqual([]);
    expect(prepared.plan.moves).toHaveLength(3);
    expect(await applyPreparedPlan(deps, productionPolicy, prepared)).toMatchObject({ kind: 'done', created: 1, moved: 3 });
    // 没选的收藏夹不受影响
    expect(server.contents()[3]).toEqual(before[3]);
    expect(await undoLastBiliPlan(deps, productionPolicy)).toEqual({ kind: 'done', leftover: [] });
    expect(server.contents()).toEqual(before);
  });
});

describe('引擎', () => {
  const folders = (): FakeHttpFolder[] => [{ id: 2, title: '学习', items: vids(100, 2) }];

  it('两档都不可用时抛 NoEngineError，不连接、不调模型', async () => {
    const { stats, deps } = setup(folders());
    const { engines, calls } = fakeEngines([]);
    await expect(generateBiliPlan(deps, productionPolicy, engines, [2])).rejects.toBeInstanceOf(NoEngineError);
    expect(calls).toEqual({ byok: 0, local: 0 });
    expect(stats.connects).toBe(0);
  });

  it('两档都可用时先用自己的 Key，本地模型不被调用', async () => {
    const { deps } = setup(folders());
    const { engines, calls } = fakeEngines(['local', 'byok'], assignBy(() => undefined));
    const r = await generateBiliPlan(deps, productionPolicy, engines, [2]);
    expect(r.engineId).toBe('byok');
    expect(r.fallbacks).toEqual([]);
    expect(calls).toEqual({ byok: 1, local: 0 });
  });

  it('只有本地模型可用时用本地模型', async () => {
    const { deps } = setup(folders());
    const { engines, calls } = fakeEngines(['local'], assignBy(() => undefined));
    const r = await generateBiliPlan(deps, productionPolicy, engines, [2]);
    expect(r.engineId).toBe('local');
    expect(calls).toEqual({ byok: 0, local: 1 });
  });

  it('自己的 Key 失败时降到本地模型，并记入 fallbacks', async () => {
    const { deps } = setup(folders());
    const { engines, calls } = fakeEngines(['local', 'byok'], assignBy(() => undefined));
    engines.byok.organize = async () => {
      calls.byok++;
      throw new Error('Key 余额不足');
    };
    const r = await generateBiliPlan(deps, productionPolicy, engines, [2]);
    expect(r.engineId).toBe('local');
    expect(r.fallbacks).toEqual([{ engineId: 'byok', error: 'Key 余额不足' }]);
    expect(calls).toEqual({ byok: 1, local: 1 });
  });

  it('设置里锁定本地模型时只用它；锁定的那一档不可用时抛 NoEngineError', async () => {
    const { deps, stats } = setup(folders());
    settings = { engine: 'local' };
    const both = fakeEngines(['local', 'byok'], assignBy(() => undefined));
    expect((await generateBiliPlan(deps, productionPolicy, both.engines, [2])).engineId).toBe('local');
    expect(both.calls.byok).toBe(0);

    const connectsBefore = stats.connects;
    const onlyByok = fakeEngines(['byok']);
    await expect(generateBiliPlan(deps, productionPolicy, onlyByok.engines, [2])).rejects.toBeInstanceOf(NoEngineError);
    expect(onlyByok.calls.byok).toBe(0);
    // 没有可用引擎时不该去连 B 站
    expect(stats.connects).toBe(connectsBefore);
  });

  it('旧设置里的 engine: cloud 当作自动', async () => {
    settings = { engine: 'cloud' };
    const { deps } = setup(folders());
    const { engines, calls } = fakeEngines(['local', 'byok'], assignBy(() => undefined));
    expect((await generateBiliPlan(deps, productionPolicy, engines, [2])).engineId).toBe('byok');
    expect(calls.local).toBe(0);
  });

  it('没有可整理的视频时不调模型', async () => {
    const { deps } = setup([{ id: 2, title: '学习', items: [] }]);
    const { engines, calls } = fakeEngines(['local']);
    const r = await generateBiliPlan(deps, productionPolicy, engines, [2]);
    expect(r.engineId).toBeUndefined();
    expect(calls.local).toBe(0);
  });

  it('读取期间已取消：读完后停下，不调模型', async () => {
    const { deps } = setup(folders());
    const { engines, calls } = fakeEngines(['local']);
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateBiliPlan(deps, productionPolicy, engines, [2], { signal: controller.signal }),
    ).rejects.toBeDefined();
    expect(calls.local).toBe(0);
  });
});
