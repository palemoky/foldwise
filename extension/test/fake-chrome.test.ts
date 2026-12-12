import { beforeEach, describe, expect, it } from 'vitest';
import { type FakeChromeHandle, installFakeChrome } from './fake-chrome';

let h: FakeChromeHandle;
beforeEach(() => {
  h = installFakeChrome();
});

const titles = async (id: string) => (await chrome.bookmarks.getChildren(id)).map((n) => n.title);

describe('fake chrome bookmarks', () => {
  it('has default roots', async () => {
    const [root] = await chrome.bookmarks.getTree();
    expect(root.id).toBe('0');
    expect(root.title).toBe('');
    expect(root.url).toBeUndefined();
    expect(root.children?.map((c) => [c.id, c.folderType])).toEqual([
      ['1', 'bookmarks-bar'],
      ['2', 'other'],
    ]);
  });

  it('creates with incrementing ids and index', async () => {
    const a = await chrome.bookmarks.create({ parentId: '1', title: 'a', url: 'https://a' });
    const b = await chrome.bookmarks.create({ parentId: '1', title: 'b', url: 'https://b', index: 0 });
    expect(Number(b.id)).toBe(Number(a.id) + 1);
    expect(await titles('1')).toEqual(['b', 'a']);
    expect((await chrome.bookmarks.get(a.id))[0].index).toBe(1);
  });

  it('get rejects for unknown id', async () => {
    await expect(chrome.bookmarks.get('999')).rejects.toThrow("Can't find bookmark for id.");
  });

  it('move removes first, then inserts at index', async () => {
    const ids = h.seed(['a', 'b', 'c', 'd']);
    await chrome.bookmarks.move(ids.a, { parentId: '1', index: 2 });
    expect(await titles('1')).toEqual(['b', 'c', 'a', 'd']);
    await chrome.bookmarks.move(ids.d, { parentId: '1', index: 0 });
    expect(await titles('1')).toEqual(['d', 'b', 'c', 'a']);
    await chrome.bookmarks.move(ids.d, { parentId: '2' });
    expect(await titles('2')).toEqual(['d']);
    await expect(chrome.bookmarks.move(ids.b, { parentId: '1', index: 4 })).rejects.toThrow('Index out of bounds.');
    expect(await titles('1')).toEqual(['b', 'c', 'a']);
  });

  it('rejects root modifications', async () => {
    const ids = h.seed(['a']);
    const msg = "Can't modify the root bookmark folders.";
    await expect(chrome.bookmarks.create({ parentId: '0', title: 'x' })).rejects.toThrow(msg);
    await expect(chrome.bookmarks.move(ids.a, { parentId: '0' })).rejects.toThrow(msg);
    await expect(chrome.bookmarks.move('1', { parentId: '2' })).rejects.toThrow(msg);
    await expect(chrome.bookmarks.remove('2')).rejects.toThrow(msg);
    await expect(chrome.bookmarks.removeTree('0')).rejects.toThrow(msg);
  });

  it('move to missing parent rejects', async () => {
    const ids = h.seed(['a']);
    await expect(chrome.bookmarks.move(ids.a, { parentId: '999' })).rejects.toThrow();
  });

  it('remove rejects non-empty folder; removeTree works', async () => {
    const ids = h.seed([{ folder: 'F', children: ['x'] }]);
    await expect(chrome.bookmarks.remove(ids.F)).rejects.toThrow();
    await chrome.bookmarks.removeTree(ids.F);
    expect(await titles('1')).toEqual([]);
  });

  it('returns deep copies', async () => {
    h.seed(['a']);
    const [root] = await chrome.bookmarks.getTree();
    root.children![0].children![0].title = 'hacked';
    expect(await titles('1')).toEqual(['a']);
  });

  it('dump reflects the tree', () => {
    const ids = h.seed([{ folder: 'F', children: ['x'] }, 'y']);
    const d = h.dump();
    expect(d.children![0].children![0]).toEqual({
      id: ids.F,
      title: 'F',
      children: [{ id: ids.x, title: 'x', url: 'https://x.test/' }],
    });
  });

  it('failAfterWrites / clearFailures / writeLog', async () => {
    const ids = h.seed(['a', 'b', 'c']);
    h.failAfterWrites(1);
    await chrome.bookmarks.move(ids.a, { parentId: '2' });
    await expect(chrome.bookmarks.move(ids.b, { parentId: '2' })).rejects.toThrow();
    await expect(chrome.bookmarks.create({ parentId: '1', title: 'z' })).rejects.toThrow();
    expect(await titles('2')).toEqual(['a']);
    h.clearFailures();
    await chrome.bookmarks.move(ids.b, { parentId: '2' });
    expect(h.bookmarkWrites().map((w) => w.method)).toEqual(['move', 'move']);
  });

  it('seed and failures do not hit the write log', () => {
    h.seed(['a']);
    expect(h.writeLog).toEqual([]);
  });
});

describe('fake chrome storage', () => {
  it('get/set/remove with structured clone', async () => {
    const obj = { n: { v: 1 } };
    await chrome.storage.local.set({ k: obj, j: 2 });
    obj.n.v = 9;
    expect(await chrome.storage.local.get('k')).toEqual({ k: { n: { v: 1 } } });
    expect(await chrome.storage.local.get(['j', 'zz'])).toEqual({ j: 2 });
    expect(await chrome.storage.local.get({ zz: 5 })).toEqual({ zz: 5 });
    expect(Object.keys(await chrome.storage.local.get())).toEqual(['k', 'j']);
    await chrome.storage.local.remove('k');
    expect(await chrome.storage.local.get('k')).toEqual({});
    expect(await chrome.storage.session.get('j')).toEqual({});
  });

  it('storage writes share the ordered log with bookmark writes', async () => {
    const ids = h.seed(['a']);
    await chrome.storage.local.set({ s: 1 });
    await chrome.bookmarks.move(ids.a, { parentId: '2' });
    expect(h.writeLog.map((e) => `${e.kind}:${e.method}`)).toEqual(['storage:set', 'bookmarks:move']);
  });
});
