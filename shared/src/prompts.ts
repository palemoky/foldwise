import type { BookmarkMeta, ClassifyInput, FolderNode } from './types';

/**
 * 把文件夹树拍平成 "id: 路径" 列表，便于模型引用且省 token。
 * 标题为空的节点（浏览器书签树的根）不可写入，不列出，但继续向下遍历。
 */
export function flattenFolders(tree: FolderNode[], prefix = ''): { id: string; path: string }[] {
  return tree.flatMap((node) => {
    if (!node.title) return flattenFolders(node.children ?? [], prefix);
    const path = prefix ? `${prefix}/${node.title}` : node.title;
    return [{ id: node.id, path }, ...flattenFolders(node.children ?? [], path)];
  });
}

export function folderList(tree: FolderNode[]): string {
  return flattenFolders(tree)
    .map((f) => `${f.id}: ${f.path}`)
    .join('\n');
}

/** 只取主机名：整理时不需要完整 URL，省 token 也少暴露信息 */
export function safeHost(url: string): string {
  const match = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#]+)/i);
  return match ? match[1] : '';
}

export function classifyPrompt(input: ClassifyInput): string {
  return [
    "You are a bookmark organizer. Given a bookmark and the user's folder list,",
    'pick the best existing folder. Only if NO folder fits, suggest a new folder name.',
    'Reply with ONLY a JSON object:',
    '{"folderId": "<id, or empty string if suggesting a new folder>", "newFolderName": "<name, or empty string>", "reason": "<short reason in the same language as the bookmark title>"}',
    '',
    `Bookmark title: ${input.title}`,
    `Bookmark URL: ${input.url}`,
    '',
    'Folders (id: path):',
    folderList(input.folderTree),
  ].join('\n');
}

export const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    folderId: { type: 'string' },
    newFolderName: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['folderId', 'newFolderName', 'reason'],
  additionalProperties: false,
} as const;

export function organizePrompt(bookmarks: BookmarkMeta[], folderTree: FolderNode[]): string {
  const items = bookmarks.map((b) => `${b.id} | ${b.title} | ${safeHost(b.url)}`).join('\n');
  return [
    "You are a bookmark organizer. Reorganize the user's bookmarks into their folders.",
    'Rules:',
    '- Only include bookmarks that clearly belong in a different folder; leave ambiguous ones alone.',
    '- Prefer existing folders. Create at most 5 new folders, only for clear clusters of 3+ bookmarks.',
    '- New folder titles must be in the dominant language of the bookmarks.',
    'Reply with ONLY a JSON object:',
    '{"createFolders": [{"tempId": "t1", "title": "...", "parentId": "<existing folder id>"}],',
    ' "moves": [{"bookmarkId": "...", "toFolderId": "<existing folder id or tempId>"}]}',
    '',
    'Folders (id: path):',
    folderList(folderTree),
    '',
    'Bookmarks (id | title | host):',
    items,
  ].join('\n');
}

export const ORGANIZE_SCHEMA = {
  type: 'object',
  properties: {
    createFolders: {
      type: 'array',
      items: {
        type: 'object',
        properties: { tempId: { type: 'string' }, title: { type: 'string' }, parentId: { type: 'string' } },
        required: ['tempId', 'title', 'parentId'],
        additionalProperties: false,
      },
    },
    moves: {
      type: 'array',
      items: {
        type: 'object',
        properties: { bookmarkId: { type: 'string' }, toFolderId: { type: 'string' } },
        required: ['bookmarkId', 'toFolderId'],
        additionalProperties: false,
      },
    },
  },
  required: ['createFolders', 'moves'],
  additionalProperties: false,
} as const;
