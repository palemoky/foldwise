// 与 worker/src/types.ts 保持同形（M2 前抽 shared 包）
export interface FolderNode {
  id: string;
  title: string;
  children?: FolderNode[];
}

export interface BookmarkMeta {
  id: string;
  title: string;
  url: string;
  parentId?: string;
}

export interface Suggestion {
  folderId?: string;
  newFolderName?: string;
  reason?: string;
}

export interface OrganizePlan {
  createFolders: { tempId: string; title: string; parentId: string }[];
  moves: { bookmarkId: string; toFolderId: string }[];
}

/** 从完整书签树里抽出文件夹结构（隐私红线：只含文件夹名，不含书签内容） */
export function extractFolderTree(nodes: chrome.bookmarks.BookmarkTreeNode[]): FolderNode[] {
  const folders: FolderNode[] = [];
  for (const node of nodes) {
    if (node.url) continue;
    folders.push({
      id: node.id,
      title: node.title,
      children: node.children ? extractFolderTree(node.children) : undefined,
    });
  }
  return folders;
}

export function countBookmarks(nodes: chrome.bookmarks.BookmarkTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.url) count += 1;
    if (node.children) count += countBookmarks(node.children);
  }
  return count;
}

/** 收集全量书签（拍平）+ 文件夹树 + 文件夹路径表（渲染 diff 用） */
export async function collectAll(): Promise<{
  bookmarks: BookmarkMeta[];
  folderTree: FolderNode[];
  folderPaths: Map<string, string>;
}> {
  const tree = await chrome.bookmarks.getTree();
  const bookmarks: BookmarkMeta[] = [];
  const folderPaths = new Map<string, string>();

  const walk = (nodes: chrome.bookmarks.BookmarkTreeNode[], prefix: string) => {
    for (const node of nodes) {
      if (node.url) {
        bookmarks.push({ id: node.id, title: node.title, url: node.url, parentId: node.parentId });
      } else {
        const path = node.title ? (prefix ? `${prefix}/${node.title}` : node.title) : prefix;
        folderPaths.set(node.id, path);
        if (node.children) walk(node.children, path);
      }
    }
  };
  walk(tree, '');
  return { bookmarks, folderTree: extractFolderTree(tree), folderPaths };
}

/** 采纳单条分类建议：必要时先建文件夹，再移动书签 */
export async function adoptSuggestion(bookmarkId: string, suggestion: Suggestion): Promise<void> {
  let targetFolderId = suggestion.folderId;
  if (!targetFolderId && suggestion.newFolderName) {
    const [root] = await chrome.bookmarks.getTree();
    const bar = root.children?.[0]; // 书签栏
    const folder = await chrome.bookmarks.create({ parentId: bar?.id, title: suggestion.newFolderName });
    targetFolderId = folder.id;
  }
  if (targetFolderId) await chrome.bookmarks.move(bookmarkId, { parentId: targetFolderId });
}

// ---- 整理方案的应用与撤销 ----

export interface UndoSnapshot {
  jobId: string;
  moves: { bookmarkId: string; oldParentId: string }[];
  createdFolderIds: string[];
}

/** 应用整理方案：先建新文件夹，再逐条移动；返回撤销快照（调用方负责持久化） */
export async function applyPlan(jobId: string, plan: OrganizePlan): Promise<UndoSnapshot> {
  const tempIdMap = new Map<string, string>();
  const createdFolderIds: string[] = [];
  for (const f of plan.createFolders) {
    const node = await chrome.bookmarks.create({ parentId: f.parentId, title: f.title });
    tempIdMap.set(f.tempId, node.id);
    createdFolderIds.push(node.id);
  }

  const snapshot: UndoSnapshot = { jobId, moves: [], createdFolderIds };
  for (const m of plan.moves) {
    const [node] = await chrome.bookmarks.get(m.bookmarkId);
    const target = tempIdMap.get(m.toFolderId) ?? m.toFolderId;
    if (!node.parentId || node.parentId === target) continue;
    snapshot.moves.push({ bookmarkId: m.bookmarkId, oldParentId: node.parentId });
    await chrome.bookmarks.move(m.bookmarkId, { parentId: target });
  }
  return snapshot;
}

/** 撤销：书签移回原文件夹，清掉整理时新建且已空的文件夹 */
export async function undoPlan(snapshot: UndoSnapshot): Promise<void> {
  for (const m of snapshot.moves) {
    try {
      await chrome.bookmarks.move(m.bookmarkId, { parentId: m.oldParentId });
    } catch {
      // 书签或原文件夹已被用户删除，跳过
    }
  }
  for (const folderId of snapshot.createdFolderIds) {
    try {
      const children = await chrome.bookmarks.getChildren(folderId);
      if (children.length === 0) await chrome.bookmarks.remove(folderId);
    } catch {
      // 文件夹已不存在
    }
  }
}
