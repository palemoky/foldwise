import { beforeEach, describe, expect, it } from 'vitest';
import { ADOPT_UNDO_KEY, adoptSuggestion, undoPlan, type UndoSnapshot } from '../src/bookmarks';
import { installFakeChrome } from './fake-chrome';

let h: ReturnType<typeof installFakeChrome>;
let ids: Record<string, string>;

beforeEach(() => {
  h = installFakeChrome();
  ids = h.seed(['a', 'b', 'c', { folder: 'F', children: ['x'] }]);
});

const stored = async () =>
  ((await chrome.storage.local.get(ADOPT_UNDO_KEY)) as Record<string, UndoSnapshot | undefined>)[ADOPT_UNDO_KEY];

describe('adoptSuggestion', () => {
  it('移到现有文件夹，撤销后与之前完全一致', async () => {
    const before = h.dump();
    const snapshot = await adoptSuggestion(ids.b, { folderId: ids.F });
    expect((await chrome.bookmarks.get(ids.b))[0].parentId).toBe(ids.F);
    expect(await stored()).toEqual(snapshot);
    await undoPlan(snapshot);
    expect(h.dump()).toEqual(before);
  });

  it('新建文件夹建在书签栏下，撤销后文件夹被删', async () => {
    const before = h.dump();
    const snapshot = await adoptSuggestion(ids.a, { newFolderName: '新类别' });
    const parent = (await chrome.bookmarks.get((await chrome.bookmarks.get(ids.a))[0].parentId!))[0];
    expect(parent.title).toBe('新类别');
    expect(parent.parentId).toBe('1');
    await undoPlan(snapshot);
    expect(h.dump()).toEqual(before);
  });

  it('撤销快照在移动之前就已落盘', async () => {
    await adoptSuggestion(ids.b, { folderId: ids.F });
    const firstMove = h.writeLog.findIndex((e) => e.kind === 'bookmarks' && e.method === 'move');
    const firstStore = h.writeLog.findIndex((e) => e.kind === 'storage' && e.method === 'set');
    expect(firstStore).toBeGreaterThanOrEqual(0);
    expect(firstStore).toBeLessThan(firstMove);
  });

  it('目标文件夹已被删除：抛错，书签不动', async () => {
    const before = h.dump();
    await expect(adoptSuggestion(ids.b, { folderId: '9999' })).rejects.toThrow();
    expect(h.dump()).toEqual(before);
    expect(await stored()).toBeUndefined();
  });

  it('目标是根节点：抛错，书签不动', async () => {
    const before = h.dump();
    await expect(adoptSuggestion(ids.b, { folderId: '0' })).rejects.toThrow();
    expect(h.dump()).toEqual(before);
  });

  it('要新建文件夹但书签已被删除：抛错，不留下空文件夹', async () => {
    await chrome.bookmarks.remove(ids.a);
    const before = h.dump();
    await expect(adoptSuggestion(ids.a, { newFolderName: '新类别' })).rejects.toThrow();
    expect(h.dump()).toEqual(before);
  });

  it('失败的采纳不影响上一次成功采纳的撤销记录', async () => {
    const first = await adoptSuggestion(ids.a, { folderId: ids.F });
    await expect(adoptSuggestion(ids.b, { folderId: '9999' })).rejects.toThrow();
    expect(await stored()).toEqual(first);
  });

  it('建议里没有目标：抛错', async () => {
    await expect(adoptSuggestion(ids.a, {})).rejects.toThrow();
  });
});
