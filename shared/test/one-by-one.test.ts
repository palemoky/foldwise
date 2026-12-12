import { describe, expect, it, vi } from 'vitest';
import { runOrganize, runOrganizeOneByOne } from '../src/plan';
import type { BookmarkMeta, ChatFn, FolderNode } from '../src/types';

const tree: FolderNode[] = [
  {
    id: '0',
    title: '',
    children: [
      { id: '1', title: '书签栏', children: [{ id: '10', title: '编程', children: [{ id: '11', title: '后端' }] }, { id: '12', title: '读书' }] },
      { id: '2', title: '其他书签' },
    ],
  },
];
const bm = (id: string, title: string, parentId = '1'): BookmarkMeta => ({ id, title, url: `https://${id}.test/`, parentId });
const reply = (folderId: string, newFolderName = '') => JSON.stringify({ topic: 't', folderId, newFolderName, reason: 'r' });

/** 按书签标题里的关键字决定回复 */
function chatBy(rules: [string, string | (() => string)][]): ChatFn & ReturnType<typeof vi.fn> {
  return vi.fn(async (prompt: string) => {
    const title = prompt.match(/Bookmark title: (.*)/)![1];
    const hit = rules.find(([k]) => title.includes(k));
    if (!hit) return reply('');
    return typeof hit[1] === 'string' ? hit[1] : hit[1]();
  }) as never;
}

describe('runOrganizeOneByOne', () => {
  it('逐条分类；已在目标里的不动', async () => {
    const chat = chatBy([['redis', reply('11')], ['小说', reply('12')]]);
    const plan = await runOrganizeOneByOne(chat, { bookmarks: [bm('a', 'redis'), bm('b', '小说', '12')], folderTree: tree });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(plan).toEqual({ createFolders: [], moves: [{ bookmarkId: 'a', toFolderId: '11' }] });
  });

  it('新文件夹会成为后面书签的候选，同类聚到一起', async () => {
    const chat = vi.fn(async (prompt: string) => {
      // 第一次没有「健身」，提出新建；之后候选列表里有它（id n0），直接选
      return prompt.includes('n0: 健身') ? reply('n0') : reply('', '健身');
    }) as never as ChatFn;
    const plan = await runOrganizeOneByOne(chat, { bookmarks: [bm('a', 'x'), bm('b', 'y'), bm('c', 'z')], folderTree: tree });
    expect(plan.createFolders).toEqual([{ tempId: 'n0', title: '健身', parentId: '1' }]);
    expect(plan.moves.map((m) => m.toFolderId)).toEqual(['n0', 'n0', 'n0']);
  });

  it('重复提出同名新文件夹时合并；和现有文件夹同名时用现有的', async () => {
    const chat = chatBy([['摄', reply('', '摄影')], ['书', reply('', '读书')]]);
    const plan = await runOrganizeOneByOne(chat, {
      bookmarks: [bm('a', '摄1'), bm('b', '摄2'), bm('c', '书评')],
      folderTree: tree,
    });
    expect(plan.createFolders).toEqual([{ tempId: 'n0', title: '摄影', parentId: '1' }]);
    expect(plan.moves).toEqual([
      { bookmarkId: 'a', toFolderId: 'n0' },
      { bookmarkId: 'b', toFolderId: 'n0' },
      { bookmarkId: 'c', toFolderId: '12' },
    ]);
  });

  it('只有一条书签的新文件夹不建，那条书签留在原位', async () => {
    const chat = chatBy([['孤', reply('', '冷门')], ['redis', reply('11')]]);
    const plan = await runOrganizeOneByOne(chat, { bookmarks: [bm('a', '孤例'), bm('b', 'redis')], folderTree: tree });
    expect(plan).toEqual({ createFolders: [], moves: [{ bookmarkId: 'b', toFolderId: '11' }] });
  });

  it('某一条输出解析不了：跳过这一条，其余继续', async () => {
    const chat = chatBy([['坏', 'not json'], ['redis', reply('11')]]);
    const plan = await runOrganizeOneByOne(chat, { bookmarks: [bm('a', '坏'), bm('b', 'redis')], folderTree: tree });
    expect(plan.moves).toEqual([{ bookmarkId: 'b', toFolderId: '11' }]);
  });

  it('引擎本身出错：中断并向上抛', async () => {
    const chat = vi.fn(async () => {
      throw new Error('model crashed');
    }) as never as ChatFn;
    await expect(runOrganizeOneByOne(chat, { bookmarks: [bm('a', 'x')], folderTree: tree })).rejects.toThrow('model crashed');
  });

  it('取消：不再继续', async () => {
    const controller = new AbortController();
    const chat = vi.fn(async () => {
      controller.abort();
      return reply('11');
    }) as never as ChatFn;
    await expect(
      runOrganizeOneByOne(chat, { bookmarks: [bm('a', 'x'), bm('b', 'y')], folderTree: tree }, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('模型选了顶层容器：当作没有建议', async () => {
    const chat = chatBy([['x', reply('1')]]);
    const plan = await runOrganizeOneByOne(chat, { bookmarks: [bm('a', 'x', '12')], folderTree: tree });
    expect(plan.moves).toEqual([]);
  });
});

describe('runOrganize（批量）', () => {
  it('「新建」一个和现有文件夹同名的文件夹时，直接用现有的', async () => {
    const chat = (async () =>
      JSON.stringify({
        createFolders: [{ tempId: 't1', title: '读书' }],
        moves: [{ bookmarkId: 'a', toFolderId: 't1' }],
      })) as ChatFn;
    const plan = await runOrganize(chat, { bookmarks: [bm('a', 'x')], folderTree: tree });
    expect(plan).toEqual({ createFolders: [], moves: [{ bookmarkId: 'a', toFolderId: '12' }] });
  });
});
