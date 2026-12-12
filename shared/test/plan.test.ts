import { describe, expect, it, vi } from 'vitest';
import {
  type BookmarkMeta,
  type ChatFn,
  extractJson,
  type FolderNode,
  flattenFolders,
  organizePrompt,
  runClassify,
  runOrganize,
  safeHost,
} from '@sb/shared';

const fixedChat = (...replies: string[]) => {
  let i = 0;
  const fn = vi.fn(async () => replies[Math.min(i++, replies.length - 1)]);
  return fn as typeof fn & ChatFn;
};

const tree: FolderNode[] = [
  {
    id: '0',
    title: '',
    children: [
      { id: '1', title: 'Bar', children: [{ id: '10', title: 'Dev' }] },
      { id: '2', title: 'Other' },
    ],
  },
];

const bm = (id: string, parentId = '1'): BookmarkMeta => ({ id, title: `t${id}`, url: `https://h${id}.com/x`, parentId });

describe('flattenFolders', () => {
  it('skips the untitled root but keeps descendants with correct paths', () => {
    expect(flattenFolders(tree)).toEqual([
      { id: '1', path: 'Bar' },
      { id: '10', path: 'Bar/Dev' },
      { id: '2', path: 'Other' },
    ]);
  });
});

describe('safeHost', () => {
  it('handles normal, port, userinfo and invalid', () => {
    expect(safeHost('https://example.com/a/b?q=1')).toBe('example.com');
    expect(safeHost('http://example.com:8080/x')).toBe('example.com:8080');
    expect(safeHost('https://user:pass@example.com/x')).toBe('example.com');
    expect(safeHost('not a url')).toBe('');
  });
});

describe('extractJson', () => {
  it('parses plain, surrounded, fenced; null when unparseable', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Sure! Here you go: {"a":1} hope it helps')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":{"b":2}}\n```')).toEqual({ a: { b: 2 } });
    expect(extractJson('no json here')).toBeNull();
    expect(extractJson('{broken')).toBeNull();
    expect(extractJson('{not: json}')).toBeNull();
  });
});

describe('runClassify', () => {
  const input = { title: 't', url: 'https://a.com', folderTree: tree };

  it('drops folderId not in the folder list', async () => {
    const r = await runClassify(fixedChat('{"folderId":"999","newFolderName":"","reason":"r"}'), input);
    expect(r.folderId).toBeUndefined();
    expect(r.reason).toBe('r');
  });

  it('keeps a valid folderId and ignores newFolderName', async () => {
    const r = await runClassify(fixedChat('{"folderId":"10","newFolderName":"New","reason":"r"}'), input);
    expect(r.folderId).toBe('10');
    expect(r.newFolderName).toBeUndefined();
  });

  it('uses newFolderName when no valid folder', async () => {
    const r = await runClassify(fixedChat('{"folderId":"","newFolderName":" New ","reason":"r"}'), input);
    expect(r).toMatchObject({ folderId: undefined, newFolderName: 'New' });
  });

  it('throws on unparseable output', async () => {
    await expect(runClassify(fixedChat('sorry'), input)).rejects.toThrow(/unparseable/);
  });
});

describe('runOrganize', () => {
  const org = (bookmarks: BookmarkMeta[]) => ({ bookmarks, folderTree: tree });

  it('filters unknown bookmarkId and toFolderId', async () => {
    const chat = fixedChat(
      JSON.stringify({
        createFolders: [],
        moves: [
          { bookmarkId: 'nope', toFolderId: '10' },
          { bookmarkId: 'a', toFolderId: '777' },
          { bookmarkId: 'b', toFolderId: '10' },
        ],
      }),
    );
    const plan = await runOrganize(chat, org([bm('a'), bm('b')]));
    expect(plan.moves).toEqual([{ bookmarkId: 'b', toFolderId: '10' }]);
  });

  it('keeps tempIds from different batches from colliding', async () => {
    const reply = (id: string) =>
      JSON.stringify({
        createFolders: [{ tempId: 't1', title: `F${id}`, parentId: '1' }],
        moves: [{ bookmarkId: id, toFolderId: 't1' }],
      });
    const chat = fixedChat(reply('a'), reply('b'));
    const plan = await runOrganize(chat, org([bm('a'), bm('b')]), { batchSize: 1 });
    const tempIds = plan.createFolders.map((f) => f.tempId);
    expect(new Set(tempIds).size).toBe(2);
    expect(plan.moves).toHaveLength(2);
    for (const m of plan.moves) {
      const folder = plan.createFolders.find((f) => f.tempId === m.toFolderId);
      expect(folder?.title).toBe(`F${m.bookmarkId}`);
    }
  });

  it('drops moves whose target equals the current parent', async () => {
    const chat = fixedChat(JSON.stringify({ createFolders: [], moves: [{ bookmarkId: 'a', toFolderId: '1' }] }));
    const plan = await runOrganize(chat, org([bm('a', '1')]));
    expect(plan.moves).toEqual([]);
  });

  it('keeps only the first move of a duplicated bookmark', async () => {
    const chat = fixedChat(
      JSON.stringify({
        createFolders: [],
        moves: [
          { bookmarkId: 'a', toFolderId: '10' },
          { bookmarkId: 'a', toFolderId: '2' },
        ],
      }),
    );
    const plan = await runOrganize(chat, org([bm('a')]));
    expect(plan.moves).toEqual([{ bookmarkId: 'a', toFolderId: '10' }]);
  });

  it('drops new folders nobody moves into', async () => {
    const chat = fixedChat(
      JSON.stringify({
        createFolders: [{ tempId: 't1', title: 'Unused', parentId: '1' }],
        moves: [{ bookmarkId: 'a', toFolderId: '10' }],
      }),
    );
    const plan = await runOrganize(chat, org([bm('a')]));
    expect(plan.createFolders).toEqual([]);
  });

  it('puts new folders under the first top-level folder when the model gives no valid parent', async () => {
    const chat = fixedChat(
      JSON.stringify({
        createFolders: [
          { tempId: 't1', title: 'NoParent' },
          { tempId: 't2', title: 'BadParent', parentId: '404' },
          { tempId: 't3', title: 'GoodParent', parentId: '10' },
        ],
        moves: [
          { bookmarkId: 'a', toFolderId: 't1' },
          { bookmarkId: 'b', toFolderId: 't2' },
          { bookmarkId: 'c', toFolderId: 't3' },
        ],
      }),
    );
    const plan = await runOrganize(chat, org([bm('a'), bm('b'), bm('c')]));
    expect(plan.createFolders.map((f) => [f.title, f.parentId])).toEqual([
      ['NoParent', '1'],
      ['BadParent', '1'],
      ['GoodParent', '10'],
    ]);
    expect(plan.moves).toHaveLength(3);
  });

  it('never moves a bookmark into a top-level container', async () => {
    const chat = fixedChat(
      JSON.stringify({
        createFolders: [],
        moves: [
          { bookmarkId: 'a', toFolderId: '2' },
          { bookmarkId: 'b', toFolderId: '1' },
          { bookmarkId: 'c', toFolderId: '10' },
        ],
      }),
    );
    const plan = await runOrganize(chat, org([bm('a', '10'), bm('b', '10'), bm('c')]));
    expect(plan.moves).toEqual([{ bookmarkId: 'c', toFolderId: '10' }]);
  });

  it('tells the model where each bookmark currently is', async () => {
    const chat = fixedChat('{"createFolders":[],"moves":[]}');
    await runOrganize(chat, org([bm('a', '10'), bm('b', '1')]));
    const prompt = chat.mock.calls[0][0] as string;
    expect(prompt).toContain('a | ta | ha.com | Dev');
    expect(prompt).toContain('b | tb | hb.com | (unsorted)');
    expect(prompt).toContain('10: Dev');
    expect(prompt).not.toContain('1: Bar');
  });

  it('honors batchSize and reports progress', async () => {
    const chat = fixedChat('{"createFolders":[],"moves":[]}');
    const onProgress = vi.fn();
    await runOrganize(chat, org([bm('a'), bm('b'), bm('c'), bm('d'), bm('e')]), { batchSize: 2, onProgress });
    expect(chat).toHaveBeenCalledTimes(3);
    expect(onProgress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it('throws when the signal is already aborted', async () => {
    const chat = fixedChat('{"createFolders":[],"moves":[]}');
    const ac = new AbortController();
    ac.abort();
    await expect(runOrganize(chat, org([bm('a')]), { signal: ac.signal })).rejects.toThrow();
    expect(chat).not.toHaveBeenCalled();
  });

  it('throws on unparseable output', async () => {
    await expect(runOrganize(fixedChat('nope'), org([bm('a')]))).rejects.toThrow(/unparseable/);
  });
});

describe('top-level containers are not classification targets', () => {
  it('runClassify ignores a top-level folderId and falls back to the new folder name', async () => {
    const chat = fixedChat('{"topic":"x","folderId":"1","newFolderName":"摄影","reason":"r"}');
    const res = await runClassify(chat, { title: 't', url: 'https://a.com', folderTree: tree });
    expect(res.folderId).toBeUndefined();
    expect(res.newFolderName).toBe('摄影');
  });

  it('runClassify accepts a nested folder', async () => {
    const chat = fixedChat('{"topic":"x","folderId":"10","newFolderName":"","reason":"r"}');
    const res = await runClassify(chat, { title: 't', url: 'https://a.com', folderTree: tree });
    expect(res.folderId).toBe('10');
  });
});

describe('organizePrompt：不把所有书签放进同一个新文件夹', () => {
  it('写明每个主题一个新文件夹、不要建大杂烩', () => {
    const prompt = organizePrompt([bm('a')], tree);
    expect(prompt).toContain('one new folder PER TOPIC');
    expect(prompt).toContain('catch-all');
    expect(prompt).not.toContain('create ONE new folder');
  });

  it('只有在没有任何候选文件夹时才多一句「分成几个新文件夹」', () => {
    const empty: FolderNode[] = [{ id: 'root', title: '收藏夹', children: [] }];
    expect(organizePrompt([bm('a', 'x')], empty)).toContain('There are no folders yet');
    expect(organizePrompt([bm('a')], tree)).not.toContain('There are no folders yet');
  });
});

describe('vagueTitles：视频没把握就不动（只影响成批整理）', () => {
  it('只有设了 vagueTitles 才带这条规则', async () => {
    const prompts: string[] = [];
    const chat: ChatFn = async (prompt) => {
      prompts.push(prompt);
      return '{"createFolders":[],"moves":[]}';
    };
    await runOrganize(chat, { bookmarks: [bm('a')], folderTree: tree });
    await runOrganize(chat, { bookmarks: [bm('a')], folderTree: tree, vagueTitles: true });
    expect(prompts[0]).not.toContain('The items are VIDEOS');
    expect(prompts[1]).toContain('The items are VIDEOS');
  });
});
