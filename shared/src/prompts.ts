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

/**
 * 顶层文件夹：浏览器的「书签栏」「其他书签」这一层（跳过标题为空的根）。
 * 它们是装东西的容器，不是分类——把书签「归入书签栏」等于没整理，所以不作为候选目标，
 * 只用来放新建的文件夹。
 */
export function topLevelFolders(tree: FolderNode[]): FolderNode[] {
  return tree.flatMap((node) => (node.title ? [node] : topLevelFolders(node.children ?? [])));
}

/** 可以作为分类目标的文件夹：顶层容器之下的所有文件夹，路径不带顶层容器的名字 */
export function candidateFolders(tree: FolderNode[]): { id: string; path: string }[] {
  return topLevelFolders(tree).flatMap((top) => flattenFolders(top.children ?? []));
}

export function folderList(tree: FolderNode[]): string {
  const list = candidateFolders(tree);
  if (list.length === 0) return '(none yet)';
  return list.map((f) => `${f.id}: ${f.path}`).join('\n');
}

/** 只取主机名：整理时不需要完整 URL，省 token 也少暴露信息 */
export function safeHost(url: string): string {
  const match = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#]+)/i);
  return match ? match[1] : '';
}

// prompt 的规则各对应一类实测到的错误（2026-12-12，Chrome 本地模型，zh fixture）：
// 选了上级而不是更具体的子文件夹；该新建时硬塞进沾点边的文件夹；把顶层的书签栏当成目标；
// 给中文书签起英文文件夹名；新文件夹名太窄（逐条整理时第一条的名字会被后面同类的书签沿用，
// 结果 Keep、跑步、HIIT 都进了「健身计划」）。
// 成批整理把所有条目放进同一个新文件夹（2026-12-12，deepseek-flash，B 站 17 个视频、没有现成收藏夹，
// 全部进了新建的「鬼畜」）：原来的写法是 "create ONE new folder for it"，本意是每个主题一个，容易被读成总共一个。
// 改 prompt 后用调试页的「命中率评估」和改之前对比（见 prompt-eval skill）。
export function classifyPrompt(input: ClassifyInput): string {
  return [
    "You are a bookmark organizer. Decide which of the user's folders a bookmark belongs in.",
    'Rules:',
    '- First name the topic of the bookmark, then choose.',
    '- A path like "A/B" means B is a subfolder of A. Choose the MOST SPECIFIC folder that fits:',
    '  if a subfolder fits, choose the subfolder, not its parent.',
    '- If no folder is about this topic, do NOT put it in a loosely related folder.',
    '  Leave folderId empty and suggest a short new folder name for the topic instead.',
    '- Write newFolderName in the same language as the bookmark title (Chinese title -> Chinese name).',
    '- newFolderName is a broad category that other bookmarks could share, not the subject of this one page',
    '  (a page about guitar chords -> "Music", not "Guitar chords").',
    '- folderId must be copied from the list below, or be an empty string.',
    'Reply with ONLY a JSON object:',
    '{"topic": "<topic of the bookmark, a few words>", "folderId": "<id from the list, or empty string>", "newFolderName": "<new folder name if folderId is empty, else empty string>", "reason": "<short reason in the same language as the bookmark title>"}',
    '',
    `Bookmark title: ${input.title}`,
    `Bookmark URL: ${input.url}`,
    '',
    'Folders (id: path):',
    folderList(input.folderTree),
  ].join('\n');
}

// topic 放在最前面：模型按顺序生成，先说出主题再选文件夹，比直接选更准
export const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    folderId: { type: 'string' },
    newFolderName: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['topic', 'folderId', 'newFolderName', 'reason'],
  additionalProperties: false,
} as const;

// 视频标题的规则对应的实测错误（2026-12-12，deepseek-flash，B 站 17 个视频）：
// 「一位粉丝想看到自己奔跑的样子」「2008年北京奥运会开幕式」都被放进新建的「知识科普」——
// 标题看不出主题、或者没有同类的视频时，模型把它们塞进了最宽泛的那个分类。
const VAGUE_TITLE_RULES = [
  '- The items are VIDEOS. Many video titles are jokes, quotes or teasers that do not reveal the topic.',
  '  Move a video only when its title clearly shows it belongs in that folder.',
  '  A folder being broad is not a reason to put a video in it: when you are not sure, or the video is',
  '  the only one of its kind, leave it out of "moves". Leaving several videos unmoved is expected and fine.',
];

export function organizePrompt(bookmarks: BookmarkMeta[], folderTree: FolderNode[], vagueTitles = false): string {
  // 每条书签带上它现在所在的文件夹：模型不知道现状就无从判断「该不该动」
  const pathById = new Map(candidateFolders(folderTree).map((f) => [f.id, f.path]));
  const items = bookmarks
    .map((b) => `${b.id} | ${b.title} | ${safeHost(b.url)} | ${pathById.get(b.parentId ?? '') ?? '(unsorted)'}`)
    .join('\n');
  return [
    "You are a bookmark organizer. Sort the user's bookmarks into their folders.",
    'Go through EVERY bookmark below and decide its best folder:',
    '- A path like "A/B" means B is a subfolder of A. Choose the MOST SPECIFIC folder that fits:',
    '  if a subfolder fits, choose the subfolder, not its parent.',
    '- If the bookmark is already in its best folder, leave it out of "moves".',
    '- "(unsorted)" bookmarks have no folder yet: move each one into the folder for its topic.',
    '- If no folder is about a bookmark\'s topic, do NOT put it in a loosely related folder.',
    '  Group such bookmarks by topic and create one new folder PER TOPIC (each holding 2 or more bookmarks);',
    '  a single bookmark with no matching folder stays where it is.',
    '- Different topics get different folders. Never put unrelated bookmarks into one catch-all folder:',
    '  if a new folder would hold most of the bookmarks, split it into narrower topics.',
    // 没有任何现成文件夹时，上面几条都以「先找现有文件夹」为前提，模型容易只建一个文件夹了事
    ...(candidateFolders(folderTree).length === 0
      ? ['- There are no folders yet: sort the bookmarks into several new topic folders.']
      : []),
    '- New folder titles are short and in the dominant language of the bookmarks. At most 5 new folders.',
    ...(vagueTitles ? VAGUE_TITLE_RULES : []),
    'Reply with ONLY a JSON object:',
    '{"createFolders": [{"tempId": "t1", "title": "..."}],',
    ' "moves": [{"bookmarkId": "<id>", "toFolderId": "<folder id from the list, or a tempId>"}]}',
    '',
    'Folders (id: path):',
    folderList(folderTree),
    '',
    'Bookmarks (id | title | host | current folder):',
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
        // 不让模型选新文件夹建在哪：统一建在顶层容器下，少一个出错点
        properties: { tempId: { type: 'string' }, title: { type: 'string' } },
        required: ['tempId', 'title'],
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
