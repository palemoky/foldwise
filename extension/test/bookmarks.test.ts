import type { OrganizePlan } from '@sb/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyPlan,
  collectAll,
  extractFolderTree,
  type UndoSnapshot,
  undoPlan,
} from '../src/bookmarks';
import { type FakeChromeHandle, installFakeChrome } from './fake-chrome';

const SNAP_KEY = 'undoSnapshot';

let h: FakeChromeHandle;
beforeEach(() => {
  h = installFakeChrome();
});

/** persist 回调：把快照存进（假的）chrome.storage.local，和真实用法一致 */
const persistToStorage = async (snapshot: UndoSnapshot) => {
  await chrome.storage.local.set({ [SNAP_KEY]: snapshot });
};
const loadSnapshot = async () => (await chrome.storage.local.get(SNAP_KEY))[SNAP_KEY] as UndoSnapshot;

const plan = (moves: [string, string][], createFolders: OrganizePlan['createFolders'] = []): OrganizePlan => ({
  createFolders,
  moves: moves.map(([bookmarkId, toFolderId]) => ({ bookmarkId, toFolderId })),
});

/** 一个有顺序要紧的场景：A 里 6 条，从中间位置移走多条 */
function seedOrdered() {
  return h.seed([
    { folder: 'A', children: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'] },
    { folder: 'B', children: ['b1', 'b2'] },
    { folder: 'C' },
  ]);
}

describe('applyPlan + undoPlan', () => {
  it('1. undo restores the exact tree (including order)', async () => {
    const ids = seedOrdered();
    const before = h.dump();
    const { snapshot, skipped } = await applyPlan(
      'job1',
      plan([
        [ids.a2, ids.B],
        [ids.a4, ids.C],
        [ids.a5, ids.B],
        [ids.b1, ids.C],
      ]),
      persistToStorage,
    );
    expect(skipped).toEqual([]);
    expect(h.dump()).not.toEqual(before);
    await undoPlan(snapshot);
    expect(h.dump()).toEqual(before);
  });

  it('2. creates new folders (tempId) and undo removes them', async () => {
    const ids = seedOrdered();
    const before = h.dump();
    const { snapshot } = await applyPlan(
      'job2',
      plan([[ids.a3, 'tmp1'], [ids.a1, 'tmp1']], [{ tempId: 'tmp1', title: 'New', parentId: '1' }]),
      persistToStorage,
    );
    expect(snapshot.createdFolderIds).toHaveLength(1);
    const newId = snapshot.createdFolderIds[0];
    const kids = await chrome.bookmarks.getChildren(newId);
    expect(kids.map((k) => k.id)).toEqual([ids.a3, ids.a1]);
    await undoPlan(snapshot);
    expect(h.dump()).toEqual(before);
    await expect(chrome.bookmarks.get(newId)).rejects.toThrow();
  });

  it('3. undo keeps a created folder that the user has since filled', async () => {
    const ids = seedOrdered();
    const { snapshot } = await applyPlan(
      'job3',
      plan([[ids.a3, 'tmp1']], [{ tempId: 'tmp1', title: 'New', parentId: '1' }]),
      persistToStorage,
    );
    const newId = snapshot.createdFolderIds[0];
    const mine = await chrome.bookmarks.create({ parentId: newId, title: 'mine', url: 'https://mine.test/' });
    await undoPlan(snapshot);
    const kids = await chrome.bookmarks.getChildren(newId);
    expect(kids.map((k) => k.id)).toEqual([mine.id]);
  });

  it('4. interrupting at any write still lets the persisted snapshot restore the tree', async () => {
    for (let k = 0; k <= 8; k++) {
      h = installFakeChrome();
      const ids = seedOrdered();
      const before = h.dump();
      h.failAfterWrites(k);
      try {
        await applyPlan(
          `job4-${k}`,
          plan(
            [
              [ids.a2, 'tmp1'],
              [ids.a4, ids.C],
              [ids.a5, 'tmp1'],
              [ids.b1, ids.C],
              [ids.a6, ids.B],
            ],
            [{ tempId: 'tmp1', title: 'New', parentId: '2' }],
          ),
          persistToStorage,
        );
      } catch {
        // 中断时允许抛错，这里只关心持久化的快照
      }
      h.clearFailures();
      const saved = await loadSnapshot();
      expect(saved, `k=${k}`).toBeDefined();
      await undoPlan(saved);
      expect(h.dump(), `k=${k}`).toEqual(before);
    }
  });

  it('5. persists the snapshot (containing the bookmark) before each bookmark move', async () => {
    const ids = seedOrdered();
    await applyPlan(
      'job5',
      plan([[ids.a2, ids.B], [ids.a4, ids.C], [ids.a5, 'tmp1']], [{ tempId: 'tmp1', title: 'New', parentId: '1' }]),
      persistToStorage,
    );
    const log = h.writeLog;
    const moves = log.map((e, i) => ({ e, i })).filter(({ e }) => e.kind === 'bookmarks' && e.method === 'move');
    expect(moves).toHaveLength(3);
    for (const { e, i } of moves) {
      if (e.kind !== 'bookmarks') continue;
      const bookmarkId = e.args[0] as string;
      const earlier = log.slice(0, i).filter((x) => x.kind === 'storage' && x.method === 'set');
      const covered = earlier.some((x) => {
        const snap = (x.args[0] as Record<string, UndoSnapshot>)[SNAP_KEY];
        return snap.moves.some((m) => m.bookmarkId === bookmarkId);
      });
      expect(covered, `move of ${bookmarkId}`).toBe(true);
    }
    // 新建文件夹成功后也要立刻持久化
    const createIdx = log.findIndex((e) => e.kind === 'bookmarks' && e.method === 'create');
    const next = log.slice(createIdx + 1).find((e) => e.kind === 'storage');
    expect(next && (next.args[0] as Record<string, UndoSnapshot>)[SNAP_KEY].createdFolderIds).toHaveLength(1);
  });

  it('5b. persists an empty snapshot before any write', async () => {
    const ids = seedOrdered();
    await applyPlan('job5b', plan([[ids.a2, ids.B]]), persistToStorage);
    const first = h.writeLog[0];
    expect(first.kind).toBe('storage');
    const snap = (first.args[0] as Record<string, UndoSnapshot>)[SNAP_KEY];
    expect(snap).toMatchObject({ jobId: 'job5b', moves: [], createdFolderIds: [] });
  });

  it('6. rejects and stops writing when persist throws', async () => {
    const ids = seedOrdered();
    let calls = 0;
    const persist = async () => {
      calls += 1;
      if (calls === 3) throw new Error('storage full');
    };
    await expect(
      applyPlan('job6', plan([[ids.a1, ids.B], [ids.a2, ids.B], [ids.a3, ids.B], [ids.a4, ids.B]]), persist),
    ).rejects.toThrow('storage full');
    // persist 调用：空快照、move1、move2(抛错) -> 只有第 1 次 move 真正写入
    expect(h.bookmarkWrites().filter((w) => w.method === 'move')).toHaveLength(1);
    expect(h.bookmarkWrites()).toHaveLength(1);
  });

  it('6b. removes the folder it just created when the snapshot cannot be saved', async () => {
    const ids = seedOrdered();
    const before = h.dump();
    let calls = 0;
    const persist = async () => {
      calls += 1;
      if (calls === 2) throw new Error('storage full');
    };
    await expect(
      applyPlan('job6b', plan([[ids.a1, 'tmp1']], [{ tempId: 'tmp1', title: 'New', parentId: '1' }]), persist),
    ).rejects.toThrow('storage full');
    expect(h.dump()).toEqual(before);
  });

  it('7. skips invalid items without throwing and applies the rest', async () => {
    const ids = seedOrdered();
    const before = h.dump();
    const { snapshot, skipped } = await applyPlan(
      'job7',
      plan([
        ['9999', ids.B], // 书签不存在
        [ids.a1, '0'], // 目标是根
        [ids.a2, '8888'], // 目标不存在
        [ids.a3, ids.b1], // 目标不是文件夹
        [ids.C, ids.B], // 被移动的是文件夹
        [ids.a4, 'tmpBad'], // 依赖的新文件夹建在根下
        [ids.a5, ids.B], // 合法
      ], [{ tempId: 'tmpBad', title: 'Bad', parentId: '0' }]),
      persistToStorage,
    );
    // 建不出来的文件夹本身是否也记入 skipped 规格没定，这里只要求所有被跳过的 move 都在
    expect(skipped.map((s) => s.bookmarkId)).toEqual(
      expect.arrayContaining(['9999', ids.a1, ids.a2, ids.a3, ids.C, ids.a4]),
    );
    expect(skipped.map((s) => s.bookmarkId)).not.toContain(ids.a5);
    for (const s of skipped) expect(s.reason).toBeTruthy();
    expect(snapshot.moves.map((m) => m.bookmarkId)).toEqual([ids.a5]);
    expect(snapshot.createdFolderIds).toEqual([]);
    const b = await chrome.bookmarks.getChildren(ids.B);
    expect(b.map((n) => n.id)).toEqual([ids.b1, ids.b2, ids.a5]);
    await undoPlan(snapshot);
    expect(h.dump()).toEqual(before);
  });

  it('7b. new folder under a missing parent is skipped along with its moves', async () => {
    const ids = seedOrdered();
    const { skipped, snapshot } = await applyPlan(
      'job7b',
      plan([[ids.a1, 'tmp1']], [{ tempId: 'tmp1', title: 'Bad', parentId: '7777' }]),
      persistToStorage,
    );
    expect(skipped.map((s) => s.bookmarkId)).toContain(ids.a1);
    expect(snapshot.createdFolderIds).toEqual([]);
    expect(h.bookmarkWrites().filter((w) => w.method === 'create' || w.method === 'move')).toEqual([]);
  });

  it('8. bookmark already in target: no write, not skipped', async () => {
    const ids = seedOrdered();
    const { skipped, snapshot } = await applyPlan('job8', plan([[ids.a1, ids.A]]), persistToStorage);
    expect(skipped).toEqual([]);
    expect(snapshot.moves).toEqual([]);
    expect(h.bookmarkWrites()).toEqual([]);
  });

  it('9. undo tolerates deleted bookmarks and deleted original folders', async () => {
    const ids = seedOrdered();
    const { snapshot } = await applyPlan(
      'job9',
      plan([[ids.a2, ids.C], [ids.a3, ids.C], [ids.b1, ids.C], [ids.b2, ids.C]]),
      persistToStorage,
    );
    await chrome.bookmarks.remove(ids.a3); // 用户删了书签
    await chrome.bookmarks.removeTree(ids.B); // 用户删了原文件夹（里面已空）
    await expect(undoPlan(snapshot)).resolves.toBeUndefined();
    const a = await chrome.bookmarks.getChildren(ids.A);
    expect(a.map((n) => n.id)).toEqual([ids.a1, ids.a2, ids.a4, ids.a5, ids.a6]);
  });
});

describe('folder tree extraction', () => {
  it('10. extractFolderTree has no root; top level is bar + other', async () => {
    h.seed([{ folder: 'F', children: ['x'] }, 'y']);
    const tree = extractFolderTree(await chrome.bookmarks.getTree());
    expect(tree.map((n) => n.id)).toEqual(['1', '2']);
    expect(JSON.stringify(tree)).not.toContain('"id":"0"');
    expect(tree[0].children?.map((c) => c.title)).toEqual(['F']);
  });

  it('10. collectAll().folderTree has no root', async () => {
    const ids = h.seed([{ folder: 'F', children: ['x'] }]);
    const { folderTree, bookmarks, folderPaths } = await collectAll();
    expect(folderTree.map((n) => n.id)).toEqual(['1', '2']);
    expect(bookmarks.map((b) => b.title)).toEqual(['x']);
    expect(folderPaths.get(ids.F)).toContain('F');
  });
});
