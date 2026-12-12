import { candidateFolders } from '@sb/shared';
import type { OrganizePlan } from '@sb/shared';
import { describe, expect, it } from 'vitest';
import { BiliError, type BiliFolder, type BiliItem } from '../src/bilibili/api';
import {
  applyBiliPlan,
  BiliApplyError,
  loadLibrary,
  ownedFolderIdsOf,
  toBiliPlan,
  toOrganizeInput,
  undoBiliPlan,
  type BiliLibrary,
  type BiliOrganizeClient,
  type BiliPlan,
  type BiliUndoSnapshot,
} from '../src/bilibili/organize';

const MID = 4242;
const PAGE = 20;

type Op = 'create' | 'move' | 'delete';
type LogEntry =
  | { kind: 'persist'; snapshot: BiliUndoSnapshot }
  | { kind: 'create'; title: string; id?: number }
  | { kind: 'move'; src: number; dst: number; items: { id: number; type: number }[] }
  | { kind: 'delete'; id: number };

interface FakeItem {
  id: number;
  type: number;
  title: string;
  bvid?: string;
  upperName?: string;
  invalid?: boolean;
}

/** 内存版 B 站：分页每页 20；移动的视频插到目标收藏夹最前面；可以注入「某类写操作第 N 次失败」 */
function fakeBili(initial: { id: number; title: string; items: FakeItem[] }[]) {
  const folders = new Map<number, { title: string; items: FakeItem[] }>();
  for (const f of initial) folders.set(f.id, { title: f.title, items: f.items.map((i) => ({ ...i })) });
  const log: LogEntry[] = [];
  const counts: Record<Op, number> = { create: 0, move: 0, delete: 0 };
  const fail: { op?: Op; n?: number } = {};
  let createReturnsUndefined = false;
  let nextId = 1000;

  function maybeFail(op: Op) {
    counts[op]++;
    if (fail.op === op && fail.n === counts[op]) throw new Error(`第 ${counts[op]} 次${op}失败`);
  }
  const folder = (id: number) => {
    const f = folders.get(id);
    if (!f) throw new Error(`收藏夹 ${id} 不存在`);
    return f;
  };

  const client: BiliOrganizeClient = {
    async listFolders(): Promise<BiliFolder[]> {
      return [...folders].map(([id, f]) => ({ id, title: f.title, mediaCount: f.items.length, isDefault: false }));
    },
    async listItems(folderId, page) {
      const f = folder(folderId);
      const slice = f.items.slice((page - 1) * PAGE, page * PAGE);
      const items: BiliItem[] = slice.map((it) => ({
        id: it.id,
        type: it.type,
        title: it.invalid ? '已失效视频' : it.title,
        bvid: it.bvid,
        upperName: it.upperName,
        invalid: !!it.invalid,
      }));
      return { items, hasMore: page * PAGE < f.items.length };
    },
    async createFolder(title) {
      maybeFail('create');
      const id = nextId++;
      folders.set(id, { title, items: [] });
      const ret = createReturnsUndefined ? undefined : id;
      log.push({ kind: 'create', title, id: ret });
      return { id: ret };
    },
    async moveItems(_mid, src, dst, items) {
      if (items.length > 20) throw new Error('一次最多 20 条');
      maybeFail('move');
      log.push({ kind: 'move', src, dst, items: items.map((i) => ({ ...i })) });
      const s = folder(src);
      const d = folder(dst);
      const moved: FakeItem[] = [];
      for (const it of items) {
        const i = s.items.findIndex((x) => x.id === it.id && x.type === it.type);
        if (i >= 0) moved.push(...s.items.splice(i, 1));
      }
      d.items.unshift(...moved);
    },
    async deleteFolder(_mid, id) {
      maybeFail('delete');
      if (folder(id).items.length !== 0) throw new Error('非空');
      log.push({ kind: 'delete', id });
      folders.delete(id);
    },
  };

  /** 每个收藏夹的内容集合（排序后的 id:type），用来比较应用前后 */
  const contents = () =>
    Object.fromEntries(
      [...folders].map(([id, f]) => [id, f.items.map((i) => `${i.id}:${i.type}`).sort()]),
    ) as Record<number, string[]>;
  const persist = async (s: BiliUndoSnapshot) => {
    log.push({ kind: 'persist', snapshot: s });
  };
  return {
    client,
    folders,
    log,
    contents,
    persist,
    failOn: (op: Op, n: number) => Object.assign(fail, { op, n }),
    createUndefined: () => (createReturnsUndefined = true),
  };
}

const vids = (start: number, n: number, prefix = 'v'): FakeItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: start + i, type: 2, title: `${prefix}${start + i}`, bvid: `BV${start + i}` }));

const noop = (t: string) => t;
const stripTest = (t: string) => t.replace('[test]', '').trim();
const addTest = (t: string) => `[test] ${t}`;

describe('loadLibrary', () => {
  it('翻页读全、跳过失效视频、只读 include 通过的收藏夹', async () => {
    const items = [...vids(1, 45), { id: 99, type: 2, title: 'x', invalid: true }];
    const bili = fakeBili([
      { id: 11, title: '[test] a', items },
      { id: 13, title: '真实收藏', items: vids(500, 3) },
    ]);
    const lib = await loadLibrary(bili.client, MID, (f) => f.title.includes('[test]'));
    expect(lib.folders.map((f) => f.id)).toEqual([11]);
    expect(lib.videos).toHaveLength(45);
    expect(lib.videos.every((v) => v.folderId === 11)).toBe(true);
    expect(lib.videos.some((v) => v.id === 99)).toBe(false);
    expect(lib.videos[0]).toEqual({ id: 1, type: 2, title: 'v1', bvid: 'BV1', folderId: 11 });
  });
  it('超过 maxPages 抛错', async () => {
    const bili = fakeBili([{ id: 11, title: '[test] a', items: vids(1, 41) }]);
    await expect(loadLibrary(bili.client, MID, () => true, 2)).rejects.toThrow(/2 页/);
    expect((await loadLibrary(bili.client, MID, () => true, 3)).videos).toHaveLength(41);
  });
  it('同一视频出现在两个参与整理的收藏夹里时不收', async () => {
    const bili = fakeBili([
      { id: 11, title: '[test] a', items: vids(1, 2) },
      { id: 12, title: '[test] b', items: vids(2, 2) },
    ]);
    const lib = await loadLibrary(bili.client, MID, () => true);
    expect(lib.videos.map((v) => v.id).sort()).toEqual([1, 3]);
  });
  it('include 拿到整个收藏夹，可以按 id 选', async () => {
    const bili = fakeBili([
      { id: 11, title: '学习', items: vids(1, 2) },
      { id: 12, title: '学习', items: vids(10, 2) },
    ]);
    const lib = await loadLibrary(bili.client, MID, (f) => f.id === 12);
    expect(lib.folders.map((f) => f.id)).toEqual([12]);
    expect(lib.videos.map((v) => v.id)).toEqual([10, 11]);
  });
  it('skipped：duplicates 按不同视频计数，invalid 按条数计数；没参与的收藏夹不算', async () => {
    const bad = (id: number): FakeItem => ({ id, type: 2, title: 'x', invalid: true });
    const bili = fakeBili([
      // 视频 2、3 同时在 a 和 b，视频 3 还在 c：重复的不同视频是 2 个
      { id: 11, title: 'a', items: [...vids(1, 3), bad(90), bad(91)] },
      { id: 12, title: 'b', items: [...vids(2, 2), bad(90)] },
      { id: 13, title: 'c', items: [...vids(3, 1), ...vids(7, 1)] },
      { id: 14, title: '不参与', items: [...vids(1, 1), bad(92)] },
    ]);
    const lib = await loadLibrary(bili.client, MID, (f) => f.id !== 14);
    expect(lib.skipped).toEqual({ duplicates: 2, invalid: 3 });
    expect(lib.videos.map((v) => v.id).sort()).toEqual([1, 7]);
  });
  it('skipped：没有重复和失效时都是 0', async () => {
    const bili = fakeBili([{ id: 11, title: 'a', items: vids(1, 3) }]);
    expect((await loadLibrary(bili.client, MID, () => true)).skipped).toEqual({ duplicates: 0, invalid: 0 });
  });
});

const LIB: BiliLibrary = {
  folders: [
    { id: 11, title: '[test] 学习', mediaCount: 2, isDefault: false },
    { id: 12, title: '[test]', mediaCount: 1, isDefault: false },
  ],
  videos: [
    { id: 1, type: 2, title: '线代', bvid: 'BV1', folderId: 11 },
    { id: 2, type: 2, title: '做饭', folderId: 11 },
    { id: 3, type: 12, title: '音乐', bvid: 'BV3', folderId: 12 },
  ],
  skipped: { duplicates: 0, invalid: 0 },
};

describe('toOrganizeInput', () => {
  it('只有标题、URL、收藏夹名；有虚拟根；id 映射', () => {
    const lib = {
      ...LIB,
      videos: LIB.videos.map((v) => ({ ...v, upperName: 'UP', intro: '简介', mid: MID })),
    };
    const input = toOrganizeInput(lib, (f) => stripTest(f.title));
    expect(input.bookmarks).toEqual([
      { id: '1:2', title: '线代', url: 'https://www.bilibili.com/video/BV1', parentId: '11' },
      { id: '2:2', title: '做饭', url: 'https://www.bilibili.com/', parentId: '11' },
      { id: '3:12', title: '音乐', url: 'https://www.bilibili.com/video/BV3', parentId: '12' },
    ]);
    expect(input.folderTree).toEqual([
      {
        id: 'bili-root',
        title: '收藏夹',
        children: [{ id: '11', title: '学习' }],
      },
    ]);
    const text = JSON.stringify(input);
    expect(text).not.toContain('UP');
    expect(text).not.toContain('简介');
    expect(text).not.toContain(String(MID));
    expect(text).not.toContain('[test]');
    // 虚拟根让有名字的收藏夹成为候选目标；只叫「[test]」的那个是待整理的一堆，不是候选
    expect(candidateFolders(input.folderTree).map((f) => f.id)).toEqual(['11']);
  });
  it('displayTitle 拿到整个收藏夹：对默认收藏夹返回空时它不是候选目标', () => {
    const lib: BiliLibrary = {
      folders: [
        { id: 1, title: '默认收藏夹', mediaCount: 1, isDefault: true },
        { id: 2, title: '学习', mediaCount: 0, isDefault: false },
      ],
      videos: [{ id: 5, type: 2, title: 'x', folderId: 1 }],
      skipped: { duplicates: 0, invalid: 0 },
    };
    const input = toOrganizeInput(lib, (f) => (f.isDefault ? '' : f.title));
    expect(input.bookmarks[0].parentId).toBe('1');
    expect(candidateFolders(input.folderTree).map((f) => f.id)).toEqual(['2']);
  });
});

describe('toBiliPlan', () => {
  const plan = (p: Partial<OrganizePlan>): OrganizePlan => ({ createFolders: [], moves: [], ...p });

  it('正常的移动和新建', () => {
    const { plan: p, dropped } = toBiliPlan(
      plan({
        createFolders: [{ tempId: 'n1', title: '美食', parentId: 'bili-root' }],
        moves: [
          { bookmarkId: '2:2', toFolderId: 'n1' },
          { bookmarkId: '3:12', toFolderId: '11' },
        ],
      }),
      LIB,
      addTest,
    );
    expect(dropped).toEqual([]);
    expect(p.createFolders).toEqual([{ tempId: 'n1', title: '[test] 美食' }]);
    expect(p.moves).toEqual([
      { video: LIB.videos[1], toFolderId: 'n1' },
      { video: LIB.videos[2], toFolderId: 11 },
    ]);
  });
  it('bookmarkId 不在 lib 里的丢弃', () => {
    const r = toBiliPlan(plan({ moves: [{ bookmarkId: '9:2', toFolderId: '12' }] }), LIB, addTest);
    expect(r.plan.moves).toEqual([]);
    expect(r.dropped).toHaveLength(1);
  });
  it('目标不存在的丢弃', () => {
    const r = toBiliPlan(plan({ moves: [{ bookmarkId: '1:2', toFolderId: '777' }] }), LIB, addTest);
    expect(r.plan.moves).toEqual([]);
    expect(r.dropped).toHaveLength(1);
  });
  it('目标是 bili-root 的丢弃', () => {
    const r = toBiliPlan(plan({ moves: [{ bookmarkId: '1:2', toFolderId: 'bili-root' }] }), LIB, addTest);
    expect(r.plan.moves).toEqual([]);
    expect(r.dropped).toHaveLength(1);
  });
  it('目标就是当前收藏夹的直接忽略，不算丢弃', () => {
    const r = toBiliPlan(plan({ moves: [{ bookmarkId: '1:2', toFolderId: '11' }] }), LIB, addTest);
    expect(r.plan.moves).toEqual([]);
    expect(r.dropped).toEqual([]);
  });
  it('同一视频出现多次只留第一次', () => {
    const r = toBiliPlan(
      plan({
        moves: [
          { bookmarkId: '1:2', toFolderId: '12' },
          { bookmarkId: '1:2', toFolderId: '11' },
        ],
      }),
      LIB,
      addTest,
    );
    expect(r.plan.moves).toEqual([{ video: LIB.videos[0], toFolderId: 12 }]);
    expect(r.dropped).toHaveLength(1);
  });
  it('没有移动指向的新建收藏夹去掉', () => {
    const r = toBiliPlan(
      plan({
        createFolders: [
          { tempId: 'n1', title: '空的', parentId: 'bili-root' },
          { tempId: 'n2', title: '只放已在原处的', parentId: 'bili-root' },
        ],
        moves: [{ bookmarkId: '1:2', toFolderId: '12' }],
      }),
      LIB,
      addTest,
    );
    expect(r.plan.createFolders).toEqual([]);
  });
  it('新建收藏夹和已有的同名（加前缀后比较）时改成移到已有的', () => {
    const r = toBiliPlan(
      plan({
        createFolders: [{ tempId: 'n1', title: '学习', parentId: 'bili-root' }],
        moves: [{ bookmarkId: '3:12', toFolderId: 'n1' }],
      }),
      LIB,
      addTest,
    );
    expect(r.plan.createFolders).toEqual([]);
    expect(r.plan.moves).toEqual([{ video: LIB.videos[2], toFolderId: 11 }]);
    expect(r.dropped).toEqual([]);
  });
  it('多个同名新建收藏夹合并成一个', () => {
    const r = toBiliPlan(
      plan({
        createFolders: [
          { tempId: 'n1', title: '杂项', parentId: 'bili-root' },
          { tempId: 'n2', title: '杂项', parentId: 'bili-root' },
        ],
        moves: [
          { bookmarkId: '1:2', toFolderId: 'n1' },
          { bookmarkId: '3:12', toFolderId: 'n2' },
        ],
      }),
      LIB,
      addTest,
    );
    expect(r.plan.createFolders).toEqual([{ tempId: 'n1', title: '[test] 杂项' }]);
    expect(r.plan.moves.map((m) => m.toFolderId)).toEqual(['n1', 'n1']);
  });
});

// ---- 应用与撤销 ----

async function setupLibrary(folders: { id: number; title: string; items: FakeItem[] }[]) {
  const bili = fakeBili(folders);
  const lib = await loadLibrary(bili.client, MID, (f) => f.title.includes('[test]'));
  return { bili, lib };
}

/** 把 lib 里的视频按 assign（视频 id → 目标）组装成 BiliPlan */
function planOf(lib: BiliLibrary, creates: { tempId: string; title: string }[], assign: (id: number) => number | string | undefined): BiliPlan {
  const moves: BiliPlan['moves'] = [];
  for (const v of lib.videos) {
    const to = assign(v.id);
    if (to !== undefined && to !== v.folderId) moves.push({ video: v, toFolderId: to });
  }
  return { createFolders: creates, moves };
}

const lastPersist = (log: LogEntry[], before: number): BiliUndoSnapshot | undefined => {
  for (let i = before - 1; i >= 0; i--) {
    const e = log[i];
    if (e.kind === 'persist') return e.snapshot;
  }
  return undefined;
};

describe('applyBiliPlan + undoBiliPlan', () => {
  it('应用后撤销：每个收藏夹的视频集合与之前一致，新建的收藏夹被删掉', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 25) },
      { id: 12, title: '[test] b', items: vids(100, 5) },
      { id: 13, title: '真实收藏', items: vids(500, 3) },
    ]);
    const before = bili.contents();
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id % 3 === 0 ? 'n1' : id % 3 === 1 ? 12 : 11));
    const { snapshot, skipped } = await applyBiliPlan(bili.client, MID, 'job1', plan, bili.persist);
    expect(skipped).toEqual([]);
    expect(snapshot.createdFolderIds).toHaveLength(1);
    expect(bili.contents()).not.toEqual(before);

    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot);
    expect(leftover).toEqual([]);
    expect(bili.contents()).toEqual(before);
    expect(bili.folders.has(snapshot.createdFolderIds[0])).toBe(false);
  });

  it('超过 20 条的一组被拆成多批，撤销也分批', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 45) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', planOf(lib, [], () => 12), bili.persist);
    const moves = bili.log.filter((e) => e.kind === 'move');
    expect(moves.map((m) => (m.kind === 'move' ? m.items.length : 0))).toEqual([20, 20, 5]);
    await undoBiliPlan(bili.client, MID, snapshot);
    const undoMoves = bili.log.filter((e) => e.kind === 'move').slice(3);
    expect(undoMoves.map((m) => (m.kind === 'move' ? [m.src, m.dst, m.items.length] : []))).toEqual([
      [12, 11, 20],
      [12, 11, 20],
      [12, 11, 5],
    ]);
    expect(bili.contents()[11]).toHaveLength(45);
  });

  it('中途失败（第 2 批移动）后用错误上的快照撤销，集合与之前一致', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 30) },
      { id: 12, title: '[test] b', items: vids(100, 3) },
    ]);
    const before = bili.contents();
    bili.failOn('move', 2);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id < 100 ? 'n1' : 11));
    const err = await applyBiliPlan(bili.client, MID, 'job', plan, bili.persist).catch((e) => e);
    expect(err).toBeInstanceOf(BiliApplyError);
    const snap = (err as BiliApplyError).snapshot;
    // 已持久化：最后一次 persist 就是错误上带的快照
    expect(lastPersist(bili.log, bili.log.length)).toEqual(snap);
    expect(snap.createdFolderIds).toHaveLength(1);
    // 第 2 批已记进快照但没发生
    expect(snap.moves).toHaveLength(30);
    expect(bili.log.filter((e) => e.kind === 'move')).toHaveLength(1);

    const { leftover } = await undoBiliPlan(bili.client, MID, snap);
    expect(leftover).toEqual([]);
    expect(bili.contents()).toEqual(before);
  });

  it('快照先于写入：第一次写之前已持久化快照（带应用前的收藏夹和要新建的标题）；每批移动之前快照已包含它；新建后立刻记下', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 25) },
      { id: 12, title: '[test] b', items: vids(100, 3) },
    ]);
    const plan = planOf(
      lib,
      [
        { tempId: 'n1', title: '[test] x' },
        { tempId: 'n2', title: '[test] y' },
      ],
      (id) => (id < 10 ? 'n1' : id < 100 ? 12 : 'n2'),
    );
    await applyBiliPlan(bili.client, MID, 'job', plan, bili.persist);
    const { log } = bili;
    expect(log[0]).toEqual({
      kind: 'persist',
      snapshot: {
        jobId: 'job',
        createdFolderIds: [],
        moves: [],
        folderIdsBefore: [11, 12],
        pendingCreateTitles: ['[test] x', '[test] y'],
      },
    });
    const firstCreate = log.findIndex((e) => e.kind === 'create');
    expect(lastPersist(log, firstCreate)?.pendingCreateTitles).toEqual(['[test] x', '[test] y']);
    let writes = 0;
    log.forEach((e, i) => {
      if (e.kind === 'move') {
        writes++;
        const snap = lastPersist(log, i)!;
        for (const it of e.items) {
          expect(snap.moves).toContainEqual({ id: it.id, type: it.type, fromFolderId: e.src, toFolderId: e.dst });
        }
      }
      if (e.kind === 'create') {
        writes++;
        const next = log[i + 1];
        expect(next.kind).toBe('persist');
        if (next.kind === 'persist') expect(next.snapshot.createdFolderIds).toContain(e.id);
      }
    });
    expect(writes).toBeGreaterThanOrEqual(4);
  });

  it('没有新建时第一次持久化的是空快照，不带新建相关的字段', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 2) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    await applyBiliPlan(bili.client, MID, 'job', planOf(lib, [], () => 12), bili.persist);
    expect(bili.log[0]).toEqual({ kind: 'persist', snapshot: { jobId: 'job', createdFolderIds: [], moves: [] } });
  });

  it('应用前视频已被用户移走：跳过、不进快照，其余照常；撤销后集合一致', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 4) },
      { id: 12, title: '[test] b', items: vids(100, 2) },
      { id: 13, title: '真实收藏', items: [] },
    ]);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id < 3 ? 'n1' : id < 100 ? 12 : 11));
    // 生成方案之后、应用之前，用户把视频 1 和 101 挪到了别处
    await bili.client.moveItems(MID, 11, 13, [{ id: 1, type: 2 }]);
    await bili.client.moveItems(MID, 12, 13, [{ id: 101, type: 2 }]);
    bili.log.length = 0;
    const before = bili.contents();

    const { snapshot, skipped } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(skipped).toEqual(['视频「v1」已不在原收藏夹，未移动', '视频「v101」已不在原收藏夹，未移动']);
    const movedKeys = snapshot.moves.map((m) => m.id).sort((a, b) => a - b);
    expect(movedKeys).toEqual([2, 3, 4, 100]);
    expect(bili.contents()[13]).toEqual(['101:2', '1:2']);
    const newId = snapshot.createdFolderIds[0];
    expect(bili.contents()[newId]).toEqual(['2:2']);

    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot);
    expect(leftover).toEqual([]);
    expect(bili.contents()).toEqual(before);
  });

  it('应用前重新核对：每个源收藏夹只读一次', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 30) },
      { id: 12, title: '[test] b', items: [] },
      { id: 13, title: '[test] c', items: [] },
    ]);
    const reads: number[] = [];
    const listItems = bili.client.listItems;
    bili.client.listItems = async (folderId, page) => {
      if (page === 1) reads.push(folderId);
      return listItems(folderId, page);
    };
    await applyBiliPlan(bili.client, MID, 'j', planOf(lib, [], (id) => (id % 2 ? 12 : 13)), bili.persist);
    expect(reads).toEqual([11]);
  });

  it('应用前读源收藏夹失败：抛 BiliApplyError，不再写', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    bili.client.listItems = async () => {
      throw new Error('读取失败');
    };
    const err = await applyBiliPlan(bili.client, MID, 'j', planOf(lib, [], () => 12), bili.persist).catch((e) => e);
    expect(err).toBeInstanceOf(BiliApplyError);
    expect((err as BiliApplyError).snapshot.moves).toEqual([]);
    expect(bili.log.filter((e) => e.kind === 'move')).toEqual([]);
  });

  it('新建生效但没拿到 id：撤销时孤儿被删掉，用户原有的同名空收藏夹还在', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 4) },
      { id: 12, title: '[test] b', items: [] },
      // 用户原本就有的同名空收藏夹（没参与这次整理）
      { id: 14, title: '新', items: [] },
    ]);
    const before = bili.contents();
    bili.createUndefined();
    const plan = planOf(lib, [{ tempId: 'n1', title: '新' }], (id) => (id <= 2 ? 'n1' : 12));
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(snapshot.folderIdsBefore).toEqual([11, 12, 14]);
    const orphan = [...bili.folders.keys()].find((id) => !(id in before))!;
    expect(bili.folders.get(orphan)?.title).toBe('新');
    // 新建循环结束后按列表核对过：孤儿已经记进 createdFolderIds，pending 清空并持久化
    expect(snapshot.createdFolderIds).toEqual([orphan]);
    expect(snapshot.pendingCreateTitles).toEqual([]);
    expect(lastPersist(bili.log, bili.log.length)?.createdFolderIds).toEqual([orphan]);

    const owned = ownedFolderIdsOf(snapshot, await bili.client.listFolders(MID));
    expect(owned).toEqual([orphan]);
    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot, owned);
    expect(leftover).toEqual([]);
    expect(bili.folders.has(orphan)).toBe(false);
    expect(bili.folders.has(14)).toBe(true);
    expect(bili.contents()).toEqual(before);
  });

  it('新建后还没存快照就中断：用最后一次持久化的快照撤销，孤儿被删掉，原有同名空收藏夹还在', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 4) },
      { id: 12, title: '[test] b', items: [] },
      { id: 14, title: '[test] 新', items: [] },
    ]);
    const before = bili.contents();
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id <= 2 ? 'n1' : 12));
    // 模拟页面在新建之后、记下 id 之前被关掉：第二次持久化起都没有落盘
    const saved: BiliUndoSnapshot[] = [];
    const persist = async (s: BiliUndoSnapshot) => {
      if (saved.length >= 1) throw new Error('页面已关闭');
      saved.push(s);
    };
    await applyBiliPlan(bili.client, MID, 'j', plan, persist).catch(() => undefined);
    const last = saved[saved.length - 1];
    expect(last.createdFolderIds).toEqual([]);
    expect(last.pendingCreateTitles).toEqual(['[test] 新']);
    const orphan = [...bili.folders.keys()].find((id) => !(id in before))!;
    expect(orphan).toBeDefined();

    const owned = ownedFolderIdsOf(last, await bili.client.listFolders(MID));
    expect(owned).toEqual([orphan]);
    const { leftover } = await undoBiliPlan(bili.client, MID, last, owned);
    expect(leftover).toEqual([]);
    expect(bili.folders.has(orphan)).toBe(false);
    expect(bili.folders.has(14)).toBe(true);
    expect(bili.contents()).toEqual(before);
  });

  it('createFolder 没给 id 时，对应的移动记入 skipped，其余照常', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 4) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    bili.createUndefined();
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id <= 2 ? 'n1' : 12));
    const { snapshot, skipped } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    // 建出来的空收藏夹在核对时被认领，但这次不往里移
    expect(snapshot.createdFolderIds).toHaveLength(1);
    expect(snapshot.moves).toHaveLength(2);
    expect(skipped).toHaveLength(3); // 新建一条 + 两个视频
    expect(bili.contents()[12]).toHaveLength(2);
  });

  it('persist 失败时不再写，抛 BiliApplyError', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 2) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    const err = await applyBiliPlan(bili.client, MID, 'j', planOf(lib, [], () => 12), async () => {
      throw new Error('存储满了');
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BiliApplyError);
    expect(bili.log.filter((e) => e.kind !== 'persist')).toEqual([]);
  });

  it('撤销时视频已被用户移走：跳过不报错；新建收藏夹里被放了别的视频：不删，写进 leftover', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
      { id: 13, title: '[test] c', items: vids(200, 1) },
    ]);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id === 1 ? 12 : id < 100 ? 'n1' : undefined));
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    const newId = snapshot.createdFolderIds[0];
    // 用户把视频 1 从 b 移到了 c，又往新收藏夹里放了视频 200
    await bili.client.moveItems(MID, 12, 13, [{ id: 1, type: 2 }]);
    await bili.client.moveItems(MID, 13, newId, [{ id: 200, type: 2 }]);

    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot);
    expect(leftover).toHaveLength(1);
    expect(leftover[0]).toContain('[test] 新');
    expect(bili.folders.has(newId)).toBe(true);
    expect(bili.contents()[11]).toEqual(['2:2', '3:2']);
    expect(bili.contents()[13]).toEqual(['1:2']);
    expect(bili.contents()[newId]).toEqual(['200:2']);
  });

  it('createFolder 抛错但请求其实生效了：撤销时也能找到并删掉', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 2) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    const before = bili.contents();
    const create = bili.client.createFolder;
    bili.client.createFolder = async (title) => {
      await create(title);
      throw new Error('超时');
    };
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], () => 'n1');
    const { snapshot, skipped } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(skipped[0]).toContain('撤销时会一并删除');
    const owned = ownedFolderIdsOf(snapshot, await bili.client.listFolders(MID));
    expect(owned).toHaveLength(1);
    await undoBiliPlan(bili.client, MID, snapshot, owned);
    expect(bili.contents()).toEqual(before);
  });

  it('撤销中单步失败不中断，写进 leftover', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 2) },
      { id: 12, title: '[test] b', items: vids(100, 2) },
    ]);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], () => 'n1');
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    bili.failOn('move', 3); // 撤销的第 1 批（前两次是应用）
    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot);
    // 一批没移回 + 新收藏夹因此非空没删
    expect(leftover).toHaveLength(2);
    expect(leftover[0]).toMatch(/移回/);
    expect(leftover[1]).toContain('没有删除');
  });
});

describe('pendingCreateTitles 的收尾', () => {
  /** 应用之后用户自己建一个空收藏夹 */
  const userCreates = (bili: ReturnType<typeof fakeBili>, id: number, title: string) =>
    bili.folders.set(id, { title, items: [] });

  it('新建被服务端明确拒绝：标题立刻移出 pending 并持久化，文案不说会删除；用户后来建的同名空收藏夹撤销后仍在', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    bili.client.createFolder = async () => {
      throw new BiliError('Bilibili 报错（code -400）：请求错误', -400);
    };
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id === 1 ? 'n1' : 12));
    const { snapshot, skipped } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(skipped[0]).toContain('失败');
    expect(skipped[0]).not.toContain('撤销时会一并删除');
    expect(snapshot.pendingCreateTitles).toEqual([]);
    // 拒绝之后紧接着的那次持久化已经去掉了这个标题
    const persists = bili.log.filter((e) => e.kind === 'persist');
    expect(persists[1]?.kind === 'persist' && persists[1].snapshot.pendingCreateTitles).toEqual([]);

    userCreates(bili, 77, '[test] 新');
    const owned = ownedFolderIdsOf(snapshot, await bili.client.listFolders(MID));
    expect(owned).toEqual([]);
    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot, owned);
    expect(leftover).toEqual([]);
    expect(bili.folders.has(77)).toBe(true);
  });

  it('新建成功拿到 id：应用后用户再建同名空收藏夹，撤销只删我们建的', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], () => 'n1');
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(snapshot.pendingCreateTitles).toEqual([]);
    const ours = snapshot.createdFolderIds[0];

    userCreates(bili, 5000, '[test] 新');
    const owned = ownedFolderIdsOf(snapshot, await bili.client.listFolders(MID));
    expect(owned).toEqual([ours]);
    const { leftover } = await undoBiliPlan(bili.client, MID, snapshot, owned);
    expect(leftover).toEqual([]);
    expect(bili.folders.has(ours)).toBe(false);
    expect(bili.folders.has(5000)).toBe(true);
  });

  it('核对时读列表失败：pending 保留，移动照常进行', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    bili.createUndefined();
    const listFolders = bili.client.listFolders;
    let calls = 0;
    bili.client.listFolders = async (mid) => {
      // 第 1 次是应用前记 folderIdsBefore，第 2 次是核对
      if (++calls === 2) throw new Error('读取失败');
      return listFolders(mid);
    };
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id === 1 ? 'n1' : 12));
    const { snapshot } = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist);
    expect(snapshot.pendingCreateTitles).toEqual(['[test] 新']);
    expect(snapshot.createdFolderIds).toEqual([]);
    expect(bili.contents()[12]).toHaveLength(2);
    // pending 留着，撤销时照样能按标题找到孤儿
    expect(ownedFolderIdsOf(snapshot, await listFolders(MID))).toHaveLength(1);
  });

  it('应用中途抛错时也做一次核对：错误上的快照已认领孤儿、pending 清空', async () => {
    const { bili, lib } = await setupLibrary([
      { id: 11, title: '[test] a', items: vids(1, 3) },
      { id: 12, title: '[test] b', items: [] },
    ]);
    bili.createUndefined();
    bili.failOn('move', 1);
    const plan = planOf(lib, [{ tempId: 'n1', title: '[test] 新' }], (id) => (id === 1 ? 'n1' : 12));
    const err = await applyBiliPlan(bili.client, MID, 'j', plan, bili.persist).catch((e) => e);
    expect(err).toBeInstanceOf(BiliApplyError);
    const snap = (err as BiliApplyError).snapshot;
    expect(snap.createdFolderIds).toHaveLength(1);
    expect(snap.pendingCreateTitles).toEqual([]);
  });
});

describe('ownedFolderIdsOf', () => {
  const f = (id: number, title: string, mediaCount = 0): BiliFolder => ({ id, title, mediaCount, isDefault: false });
  const base: BiliUndoSnapshot = {
    jobId: 'j',
    createdFolderIds: [900],
    moves: [],
    folderIdsBefore: [1, 2],
    pendingCreateTitles: ['音乐', '学习'],
  };

  it('快照里记着的总在里面（非空也算，撤销会先移回）；孤儿要求标题匹配、应用前不存在、为空', () => {
    const current = [
      f(1, '音乐'), // 应用前就有的同名空收藏夹
      f(2, '其他'),
      f(900, '音乐', 3),
      f(901, '学习'), // 孤儿
      f(902, '学习', 1), // 同名但非空：不认
      f(903, '无关'), // 标题不在计划里
    ];
    expect(ownedFolderIdsOf(base, current)).toEqual([900, 901]);
  });
  it('每个 pending 标题最多认一个孤儿，认 id 最小的', () => {
    const snap: BiliUndoSnapshot = { ...base, createdFolderIds: [], pendingCreateTitles: ['学习'] };
    expect(ownedFolderIdsOf(snap, [f(905, '学习'), f(901, '学习'), f(903, '学习')])).toEqual([901]);
  });
  it('旧快照缺少新字段时只认 createdFolderIds', () => {
    const old = { jobId: 'j', createdFolderIds: [900], moves: [] } as BiliUndoSnapshot;
    expect(ownedFolderIdsOf(old, [f(900, '音乐'), f(901, '学习')])).toEqual([900]);
    const half = { ...old, pendingCreateTitles: ['学习'] };
    expect(ownedFolderIdsOf(half, [f(901, '学习')])).toEqual([900]);
  });
  it('不传 owned 时 undoBiliPlan 只删 createdFolderIds 里的，旧快照照样能撤销', async () => {
    const bili = fakeBili([
      { id: 11, title: '[test] a', items: [] },
      { id: 900, title: '[test] 新', items: [] },
      { id: 901, title: '[test] 新', items: [] },
    ]);
    const old = { jobId: 'j', createdFolderIds: [900], moves: [] } as BiliUndoSnapshot;
    const { leftover } = await undoBiliPlan(bili.client, MID, old);
    expect(leftover).toEqual([]);
    expect(bili.folders.has(900)).toBe(false);
    expect(bili.folders.has(901)).toBe(true);
  });
});
