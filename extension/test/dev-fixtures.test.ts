import { beforeEach, describe, expect, it } from 'vitest';
import { clearAll, countBookmarks, exportTree, firstDiff, FIXTURES, planOps, seedFixture } from '../src/dev/fixtures';
import { type FakeChromeHandle, installFakeChrome } from './fake-chrome';

const zh = FIXTURES.find((f) => f.name === 'zh')!;
let h: FakeChromeHandle;
beforeEach(() => {
  h = installFakeChrome();
});

type N = { children?: N[] };
const countFolders = (n: N): number =>
  (n.children ?? []).reduce((s, c) => s + (c.children ? 1 : 0) + countFolders(c), 0);

describe('dev fixtures', () => {
  it('seeds the zh fixture with the right counts and structure', async () => {
    await seedFixture(zh);
    expect(await countBookmarks()).toBe(zh.bookmarks.length);
    const bar = h.dump().children![0];
    const inbox = zh.bookmarks.filter((b) => b.at === 'inbox').length;
    // 书签栏直接子节点 = 顶层文件夹 + inbox 书签
    expect(bar.children!.length).toBe(zh.folders.length + inbox);
    const folderOps = planOps(zh).filter((o) => o.kind === 'folder').length;
    expect(countFolders(bar)).toBe(folderOps);
    const dev = bar.children!.find((c) => c.title === '编程开发')!;
    expect(dev.children!.map((c) => c.title)).toEqual(expect.arrayContaining(['前端', '后端']));
    // 已放进文件夹的书签在正确位置
    const placed = zh.bookmarks.find((b) => b.at === 'dev-fe')!;
    const fe = dev.children!.find((c) => c.title === '前端')!;
    expect(fe.children!.some((c) => c.url === placed.url)).toBe(true);
  });

  it('reports progress', async () => {
    const calls: [number, number][] = [];
    await seedFixture(zh, (d, t) => calls.push([d, t]));
    expect(calls.at(-1)).toEqual([planOps(zh).length, planOps(zh).length]);
    expect(calls).toHaveLength(planOps(zh).length);
  });

  it('clearAll empties top-level folders but keeps them', async () => {
    h.seed(['a', { folder: 'f', children: ['b'] }], '1');
    h.seed(['c', { folder: 'g', children: ['d'] }], '2');
    await clearAll();
    const tops = h.dump().children!;
    expect(tops.map((t) => t.id)).toEqual(['1', '2']);
    expect(tops.every((t) => t.children!.length === 0)).toBe(true);
  });

  it('seeding replaces whatever was there before', async () => {
    h.seed(['old', { folder: 'oldf', children: ['x'] }], '2');
    await seedFixture(zh);
    expect(h.dump().children![1].children).toEqual([]);
    expect(await countBookmarks()).toBe(zh.bookmarks.length);
  });

  it('seed -> export is reproducible, with only title/url/children', async () => {
    await seedFixture(zh);
    const a = await exportTree();
    await seedFixture(zh);
    const b = await exportTree();
    expect(b).toBe(a);
    expect(firstDiff(a, b)).toBeNull();
    expect(a).not.toMatch(/"id"|"dateAdded"|"parentId"|"index"/);
  });

  it('firstDiff points at the first differing path', async () => {
    await seedFixture(zh);
    const a = await exportTree();
    const bar = h.dump().children![0];
    await chrome.bookmarks.move(bar.children![0].id, { parentId: '1', index: 3 });
    const b = await exportTree();
    expect(firstDiff(a, b)).toMatch(/^children\[0\]\.children\[\d+\]\./);
  });
});
