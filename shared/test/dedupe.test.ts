import { describe, expect, it } from 'vitest';
import { dedupeNewFolders, runOrganize } from '../src/plan';

describe('dedupeNewFolders', () => {
  it('同一上级下同名的新文件夹合并成第一个，move 跟着改写', () => {
    const plan = dedupeNewFolders({
      createFolders: [
        { tempId: 'a', title: '摄影', parentId: '1' },
        { tempId: 'b', title: ' 摄影 ', parentId: '1' },
        { tempId: 'c', title: '摄影', parentId: '2' },
        { tempId: 'd', title: 'Photo', parentId: '1' },
        { tempId: 'e', title: 'photo', parentId: '1' },
      ],
      moves: [
        { bookmarkId: 'x', toFolderId: 'a' },
        { bookmarkId: 'y', toFolderId: 'b' },
        { bookmarkId: 'z', toFolderId: 'c' },
        { bookmarkId: 'w', toFolderId: 'e' },
        { bookmarkId: 'v', toFolderId: '9' },
      ],
    });
    expect(plan.createFolders.map((f) => f.tempId)).toEqual(['a', 'c', 'd']);
    expect(plan.moves.map((m) => m.toFolderId)).toEqual(['a', 'a', 'c', 'd', '9']);
  });

  it('runOrganize 跨批次提出同名文件夹时只建一个', async () => {
    const folderTree = [{ id: '1', title: '书签栏' }];
    const bookmarks = ['p', 'q', 'r', 's'].map((id) => ({ id, title: id, url: `https://${id}.test/`, parentId: '1' }));
    const chat = async (prompt: string) => {
      const ids = bookmarks.filter((b) => prompt.includes(`${b.id} | `)).map((b) => b.id);
      return JSON.stringify({
        createFolders: [{ tempId: 't1', title: '摄影', parentId: '1' }],
        moves: ids.map((id) => ({ bookmarkId: id, toFolderId: 't1' })),
      });
    };
    const plan = await runOrganize(chat, { bookmarks, folderTree }, { batchSize: 2 });
    expect(plan.createFolders).toHaveLength(1);
    expect(new Set(plan.moves.map((m) => m.toFolderId))).toEqual(new Set([plan.createFolders[0].tempId]));
    expect(plan.moves).toHaveLength(4);
  });
});
