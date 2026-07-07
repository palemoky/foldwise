// 与 worker/src/types.ts 保持同形（M1 抽 shared 包）
export interface FolderNode {
  id: string;
  title: string;
  children?: FolderNode[];
}

export interface Suggestion {
  folderId?: string;
  newFolderName?: string;
  reason?: string;
}

/** 从完整书签树里抽出文件夹结构（隐私红线：不含任何书签 URL/标题以外的数据） */
export function extractFolderTree(nodes: chrome.bookmarks.BookmarkTreeNode[]): FolderNode[] {
  const folders: FolderNode[] = [];
  for (const node of nodes) {
    if (node.url) continue; // 书签本体，跳过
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
