import type { ClassifyInput, ModelProvider, OrganizeInput, OrganizePlan, Suggestion } from '@sb/shared';
import { describe, expect, it } from 'vitest';
import zh from '../../fixtures/zh.json';
import { evalClassify, evalOrganize, formatReport } from '../src/dev/eval';
import type { Fixture } from '../src/dev/fixtures';

const bm = (title: string, at: string, expect: string | null, expectNew?: string) => ({
  title,
  url: `https://example.com/${encodeURIComponent(title)}`,
  at,
  expect,
  ...(expectNew ? { expectNew } : {}),
});

// 0 放对；1 inbox->dev；2 inbox->food；3 放错（在 food，应在 dev）；4 inbox->null；5 inbox->null；6 inbox->dev
const fx: Fixture = {
  name: 'mini',
  description: '',
  folders: [{ key: 'dev', title: '开发', children: [{ key: 'fe', title: '前端' }] }, { key: 'food', title: '美食' }],
  bookmarks: [
    bm('ok', 'dev', 'dev'),
    bm('a', 'inbox', 'dev'),
    bm('b', 'inbox', 'food'),
    bm('c', 'food', 'dev'),
    bm('d', 'inbox', null, '摄影'),
    bm('e', 'inbox', null, '摄影'),
    bm('f', 'inbox', 'dev'),
  ],
};

const fake = (classify: (i: ClassifyInput) => Suggestion | Promise<Suggestion>, organize?: (i: OrganizeInput) => OrganizePlan): ModelProvider => ({
  classify: async (i) => classify(i),
  organize: async (i) => (organize ? organize(i) : { createFolders: [], moves: [] }),
});

describe('evalClassify', () => {
  it('分类计数，已放对的不评', async () => {
    const answers: Record<string, Suggestion> = {
      a: { folderId: 'dev' }, // 命中
      b: { folderId: 'dev' }, // 错放
      c: { newFolderName: 'X' }, // 不必要的新建
      d: { newFolderName: '摄影' }, // 正确新建
      e: { folderId: 'food' }, // 硬塞
      f: {}, // 失败
    };
    const r = await evalClassify(fake((i) => answers[i.title]), fx);
    expect(r.total).toBe(6);
    expect(r.counts).toEqual({ hit: 1, correctNew: 1, misplaced: 2, unnecessaryNew: 1, failed: 1, forced: 1 });
    expect(r.items.find((i) => i.title === 'd')?.newFolderName).toBe('摄影');
    expect(formatReport(r)).toContain('16.7%');
  });

  it('单条抛错不中断', async () => {
    const r = await evalClassify(
      fake((i) => {
        if (i.title === 'a') throw new Error('boom');
        return { folderId: 'dev' };
      }),
      fx,
    );
    expect(r.counts.failed).toBe(1);
    expect(r.items[0].error).toBe('boom');
    expect(r.total).toBe(6);
    expect(formatReport(r)).toContain('boom');
  });

  it('limit 与 onProgress', async () => {
    const seen: [number, number][] = [];
    const r = await evalClassify(fake(() => ({ folderId: 'dev' })), fx, { limit: 2, onProgress: (d, t) => seen.push([d, t]) });
    expect(r.total).toBe(2);
    expect(seen).toEqual([[1, 2], [2, 2]]);
  });

  it('abort 后停止并返回已完成部分', async () => {
    const ac = new AbortController();
    let n = 0;
    const r = await evalClassify(
      fake(() => {
        if (++n === 2) ac.abort();
        return { folderId: 'dev' };
      }),
      fx,
      { signal: ac.signal },
    );
    expect(r.aborted).toBe(true);
    expect(r.total).toBe(2);
  });

  it('输入里文件夹树挂在书签栏下', async () => {
    let tree: ClassifyInput['folderTree'] = [];
    await evalClassify(fake((i) => ((tree = i.folderTree), { folderId: 'dev' })), fx, { limit: 1 });
    expect(tree[0]).toMatchObject({ id: 'bar', title: '书签栏' });
    expect(tree[0].children?.[0].children?.[0].id).toBe('fe');
  });
});

describe('evalOrganize', () => {
  it('前后正确率与各类计数', async () => {
    let input: OrganizeInput | undefined;
    const plan: OrganizePlan = {
      createFolders: [{ tempId: 't1', title: '摄影', parentId: 'bar' }],
      moves: [
        { bookmarkId: '1', toFolderId: 'dev' }, // 改对
        { bookmarkId: '2', toFolderId: 'dev' }, // 错改错（本该是 food）
        { bookmarkId: '0', toFolderId: 'food' }, // 改错
        { bookmarkId: '4', toFolderId: 't1' }, // 改对（null -> 新文件夹）
        { bookmarkId: '5', toFolderId: 't1' }, // 改对
        { bookmarkId: '6', toFolderId: 'ghost' }, // 错改错
      ],
    };
    const r = await evalOrganize(fake(() => ({}), (i) => ((input = i), plan)), fx);
    expect(input?.bookmarks[1]).toMatchObject({ id: '1', parentId: 'bar' });
    expect(r.total).toBe(7);
    expect(r.beforeCorrect).toBe(1);
    expect(r.afterCorrect).toBe(3);
    expect(r.fixed).toBe(3);
    expect(r.broken).toBe(1);
    expect(r.stillWrong).toBe(3);
    expect(r.untouchedWrong).toBe(1); // 书签 3 没动
    expect(r.newFolders).toEqual([{ title: '摄影', count: 2, sameExpectNew: 2, expectNew: '摄影' }]);
    const text = formatReport(r);
    expect(text).toContain('改错');
    expect(text).toContain('42.9%');
  });

  it('limit 只取前 N 条', async () => {
    let n = 0;
    await evalOrganize(fake(() => ({}), (i) => ((n = i.bookmarks.length), { createFolders: [], moves: [] })), fx, { limit: 3 });
    expect(n).toBe(3);
  });
});

describe('真实 zh fixture', () => {
  const zhFx = zh as Fixture;
  // 答案表：按标题查标准答案
  const byTitle = new Map(zhFx.bookmarks.map((b) => [b.title, b]));

  it('总是返回标准答案 -> 命中率 100%', async () => {
    const r = await evalClassify(
      fake((i) => {
        const b = byTitle.get(i.title)!;
        return b.expect ? { folderId: b.expect } : { newFolderName: b.expectNew };
      }),
      zhFx,
    );
    expect(r.total).toBeGreaterThan(30);
    expect(r.counts.hit + r.counts.correctNew).toBe(r.total);
  });

  it('总是返回第一个文件夹 -> 命中率明显低于 100%', async () => {
    const r = await evalClassify(fake((i) => ({ folderId: i.folderTree[0].children![0].id })), zhFx);
    expect((r.counts.hit + r.counts.correctNew) / r.total).toBeLessThan(0.3);
  });
});
