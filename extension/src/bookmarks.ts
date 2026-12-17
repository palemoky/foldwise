import type { BookmarkMeta, FolderNode, OrganizePlan, Suggestion } from '@sb/shared';

export type { BookmarkMeta, FolderNode, OrganizePlan, Suggestion };

/** 书签树根节点：标题为空、不可写，不能作为任何写操作的目标 */
const ROOT_ID = '0';

/**
 * 从完整书签树里抽出文件夹结构（隐私红线：只含文件夹名，不含书签内容）。
 * 根节点本身不交给模型（否则模型可能把书签移到根下），只展开它的子节点；
 * 不可写的（managed）文件夹也不交给模型。
 */
export function extractFolderTree(nodes: chrome.bookmarks.BookmarkTreeNode[]): FolderNode[] {
  const folders: FolderNode[] = [];
  for (const node of nodes) {
    if (node.url) continue;
    if (node.id === ROOT_ID) {
      folders.push(...extractFolderTree(node.children ?? []));
      continue;
    }
    if (node.unmodifiable !== undefined) continue;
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

/** 采纳单条建议时的撤销快照存在这个键下，和一键整理的 undoSnapshot 分开，互不覆盖 */
export const ADOPT_UNDO_KEY = 'adoptUndo';

/** 采纳单条建议的撤销记录：快照加上给用户看的说明 */
export interface AdoptUndo extends UndoSnapshot {
  bookmarkTitle: string;
  target: string;
  /** 采纳时移进的文件夹。书签已经不在这里，说明之后又被挪过，不能再撤销 */
  toFolderId?: string;
}

/**
 * 采纳单条分类建议：必要时先建文件夹，再移动书签。
 * 走和一键整理同一条写路径（applyPlan）：目标会被校验，撤销快照在移动前落盘。
 * 没能移动时抛错（并清掉刚建的空文件夹），调用方负责把原因告诉用户。
 * 书签已经在目标文件夹里时什么都不写，返回的快照里 moves 为空。
 */
export async function adoptSuggestion(
  bookmarkId: string,
  suggestion: Suggestion,
  label: Pick<AdoptUndo, 'bookmarkTitle' | 'target'>,
): Promise<AdoptUndo> {
  const plan: OrganizePlan = { createFolders: [], moves: [] };
  if (suggestion.folderId) {
    plan.moves.push({ bookmarkId, toFolderId: suggestion.folderId });
  } else if (suggestion.newFolderName) {
    const [root] = await chrome.bookmarks.getTree();
    // 新版 Chrome 用 folderType 标明书签栏（@types/chrome 尚未收录）；老版本退回第一个顶层节点
    const topLevel = (root.children ?? []) as (chrome.bookmarks.BookmarkTreeNode & { folderType?: string })[];
    const bar = topLevel.find((n) => n.folderType === 'bookmarks-bar') ?? topLevel[0];
    if (!bar) throw new Error('找不到书签栏');
    plan.createFolders.push({ tempId: 'new', title: suggestion.newFolderName, parentId: bar.id });
    plan.moves.push({ bookmarkId, toFolderId: 'new' });
  } else {
    throw new Error('建议里没有目标文件夹');
  }

  // applyPlan 一开始就会覆盖这个键。这次没有移动成功时，要把上一次成功采纳的撤销记录放回去
  const { [ADOPT_UNDO_KEY]: previous } = await chrome.storage.local.get(ADOPT_UNDO_KEY);
  const restorePrevious = () =>
    previous ? chrome.storage.local.set({ [ADOPT_UNDO_KEY]: previous }) : chrome.storage.local.remove(ADOPT_UNDO_KEY);

  const withLabel = (s: UndoSnapshot): AdoptUndo => ({
    ...s,
    ...label,
    toFolderId: suggestion.folderId ?? s.createdFolderIds[0],
  });

  let saved: UndoSnapshot | undefined;
  let result: ApplyResult;
  try {
    result = await applyPlan(`adopt:${bookmarkId}`, plan, async (s) => {
      await chrome.storage.local.set({ [ADOPT_UNDO_KEY]: withLabel(s) });
      saved = s;
    });
  } catch (err) {
    // 快照存不下来（比如存储配额满）：按最后存下的快照清掉已经建的空文件夹
    if (saved) {
      await undoPlan(saved);
      await restorePrevious().catch(() => {});
    }
    throw err;
  }
  const { snapshot, skipped } = result;
  if (skipped.length > 0) {
    await undoPlan(snapshot);
    await restorePrevious();
    throw new Error(skipped[0].reason);
  }
  if (snapshot.moves.length === 0) await restorePrevious();
  return withLabel(snapshot);
}

// ---- 整理方案的应用与撤销 ----

export interface UndoSnapshot {
  jobId: string;
  moves: { bookmarkId: string; oldParentId: string; oldIndex: number }[];
  createdFolderIds: string[];
}

/** 持久化回调，由调用方实现（写进 chrome.storage.local，见 write-flow.ts） */
export type PersistSnapshot = (snapshot: UndoSnapshot) => Promise<void>;

export interface ApplyResult {
  snapshot: UndoSnapshot;
  skipped: { bookmarkId: string; reason: string }[];
}

type Node = chrome.bookmarks.BookmarkTreeNode;

/** 节点不存在时返回 undefined，而不是让调用方处理异常 */
async function getNode(id: string): Promise<Node | undefined> {
  try {
    const [node] = await chrome.bookmarks.get(id);
    return node;
  } catch {
    return undefined;
  }
}

/** 能否往这个节点里写：存在、是文件夹、不是根、不是 managed。返回不合法的原因 */
async function checkWritableFolder(id: string): Promise<string | undefined> {
  if (id === ROOT_ID) return '目标是书签树根节点';
  const node = await getNode(id);
  if (!node) return '目标文件夹不存在';
  if (node.url) return '目标不是文件夹';
  if (node.unmodifiable !== undefined) return '目标文件夹不可修改';
  return undefined;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 应用整理方案：先建新文件夹，再逐条移动。
 * 每次写入前都先把撤销所需信息持久化（红线 2），所以任何时刻中断，存下的快照都能撤销已发生的写入。
 * 单条失败只记进 skipped；persist 失败则直接抛出，因为没有快照就不能继续写。
 */
export async function applyPlan(jobId: string, plan: OrganizePlan, persist: PersistSnapshot): Promise<ApplyResult> {
  const snapshot: UndoSnapshot = { jobId, moves: [], createdFolderIds: [] };
  const skipped: ApplyResult['skipped'] = [];
  // 传副本：调用方（或测试）拿到的每次快照都是当时的状态，不会被后续修改影响
  const copy = (): UndoSnapshot => ({
    jobId,
    moves: snapshot.moves.map((m) => ({ ...m })),
    createdFolderIds: [...snapshot.createdFolderIds],
  });
  const save = () => persist(copy());

  await save();

  const tempIdMap = new Map<string, string>();
  const failedTempIds = new Set<string>();
  for (const f of plan.createFolders) {
    // parentId 允许引用前面新建的文件夹
    const parentId = tempIdMap.get(f.parentId) ?? f.parentId;
    const invalid = failedTempIds.has(f.parentId) ? '上级新建文件夹失败' : await checkWritableFolder(parentId);
    let created: Node | undefined;
    if (!invalid) {
      try {
        created = await chrome.bookmarks.create({ parentId, title: f.title });
      } catch (err) {
        skipped.push({ bookmarkId: f.tempId, reason: `新建文件夹「${f.title}」失败：${errMsg(err)}` });
      }
    } else {
      skipped.push({ bookmarkId: f.tempId, reason: `新建文件夹「${f.title}」跳过：${invalid}` });
    }
    if (!created) {
      failedTempIds.add(f.tempId);
      continue;
    }
    tempIdMap.set(f.tempId, created.id);
    snapshot.createdFolderIds.push(created.id);
    try {
      await save();
    } catch (err) {
      // 这个文件夹没能记进快照，之后撤销不掉：趁它还是空的先删掉。remove 不会删非空文件夹
      await chrome.bookmarks.remove(created.id).catch(() => {});
      throw err;
    }
  }

  for (const m of plan.moves) {
    if (failedTempIds.has(m.toFolderId)) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '目标新建文件夹未能创建' });
      continue;
    }
    const target = tempIdMap.get(m.toFolderId) ?? m.toFolderId;
    const invalidTarget = await checkWritableFolder(target);
    if (invalidTarget) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: invalidTarget });
      continue;
    }
    const node = await getNode(m.bookmarkId);
    if (!node) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '书签不存在' });
      continue;
    }
    if (!node.url) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '要移动的是文件夹' });
      continue;
    }
    if (node.unmodifiable !== undefined) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '书签不可修改' });
      continue;
    }
    if (!node.parentId) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '书签没有上级文件夹' });
      continue;
    }
    if (node.parentId === target) continue; // 已在目标里，无需写入

    let oldIndex = node.index;
    if (oldIndex === undefined) {
      try {
        const siblings = await chrome.bookmarks.getChildren(node.parentId);
        const i = siblings.findIndex((s) => s.id === node.id);
        if (i >= 0) oldIndex = i;
      } catch {
        // 下面统一按无法确定原位置处理
      }
    }
    if (oldIndex === undefined) {
      skipped.push({ bookmarkId: m.bookmarkId, reason: '无法确定书签原位置' });
      continue;
    }

    snapshot.moves.push({ bookmarkId: m.bookmarkId, oldParentId: node.parentId, oldIndex });
    await save();
    try {
      await chrome.bookmarks.move(m.bookmarkId, { parentId: target });
    } catch (err) {
      // 这条记录留在快照里：撤销时书签仍在原文件夹，undoPlan 会把它当作无需处理
      skipped.push({ bookmarkId: m.bookmarkId, reason: `移动失败：${errMsg(err)}` });
    }
  }

  return { snapshot: copy(), skipped };
}

/**
 * 撤销：按逆序把书签移回原文件夹的原位置，再按逆序删掉整理时新建且已空的文件夹。
 * 逆序保证每一步撤销时，树的状态正好是对应那次移动刚完成时的状态，所以 oldIndex 能精确还原顺序。
 */
export async function undoPlan(snapshot: UndoSnapshot): Promise<void> {
  for (const m of [...snapshot.moves].reverse()) {
    try {
      const node = await getNode(m.bookmarkId);
      if (!node) continue; // 书签已被删除
      // 已在原文件夹：多半是「已记录但移动没发生」的那条（中途中断或移动失败），不能再动它
      if (node.parentId === m.oldParentId) continue;
      const siblings = await chrome.bookmarks.getChildren(m.oldParentId); // 原文件夹不存在会抛错，跳过
      const dest = m.oldIndex <= siblings.length ? { parentId: m.oldParentId, index: m.oldIndex } : { parentId: m.oldParentId };
      await chrome.bookmarks.move(m.bookmarkId, dest);
    } catch {
      // 书签或原文件夹已被用户删除，跳过
    }
  }
  // 逆序：嵌套新建的文件夹先删子再删父
  for (const folderId of [...snapshot.createdFolderIds].reverse()) {
    try {
      const children = await chrome.bookmarks.getChildren(folderId);
      if (children.length === 0) await chrome.bookmarks.remove(folderId);
    } catch {
      // 文件夹已不存在
    }
  }
}
