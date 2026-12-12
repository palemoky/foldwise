// 测试书签的灌入 / 清空 / 导出。只依赖 chrome.bookmarks，不碰 DOM，方便在测试里用内存版 chrome 驱动。
import en from '../../../fixtures/en.json';
import large from '../../../fixtures/large.json';
import mixed from '../../../fixtures/mixed.json';
import zh from '../../../fixtures/zh.json';

export interface FolderSpec {
  key: string;
  title: string;
  children?: FolderSpec[];
}
export interface BookmarkSpec {
  title: string;
  url: string;
  /** 文件夹 key；inbox 表示直接放在书签栏下 */
  at: string;
  expect: string | null;
  expectNew?: string;
}
export interface Fixture {
  name: string;
  description: string;
  folders: FolderSpec[];
  bookmarks: BookmarkSpec[];
}

export const FIXTURES: Fixture[] = [zh, en, mixed, large] as Fixture[];

export const INBOX = 'inbox';

export type CreateOp =
  | { kind: 'folder'; key: string; title: string; parentKey: string | null }
  | { kind: 'bookmark'; title: string; url: string; parentKey: string | null };

/** fixture -> 创建操作序列：先按先序建完文件夹树，再按 bookmarks 顺序建书签。parentKey 为 null 表示书签栏 */
export function planOps(fx: Fixture): CreateOp[] {
  const ops: CreateOp[] = [];
  const walk = (folders: FolderSpec[], parentKey: string | null) => {
    for (const f of folders) {
      ops.push({ kind: 'folder', key: f.key, title: f.title, parentKey });
      walk(f.children ?? [], f.key);
    }
  };
  walk(fx.folders, null);
  const known = new Set(ops.map((o) => (o.kind === 'folder' ? o.key : '')));
  for (const b of fx.bookmarks) {
    if (b.at !== INBOX && !known.has(b.at)) throw new Error(`unknown folder key: ${b.at}`);
    ops.push({ kind: 'bookmark', title: b.title, url: b.url, parentKey: b.at === INBOX ? null : b.at });
  }
  return ops;
}

/** 书签栏 id：优先按 folderType，其次取根下第一个文件夹 */
async function bookmarksBarId(): Promise<string> {
  const [root] = await chrome.bookmarks.getTree();
  const tops = root.children ?? [];
  const bar = tops.find((n) => (n as { folderType?: string }).folderType === 'bookmarks-bar') ?? tops[0];
  if (!bar) throw new Error('找不到书签栏');
  return bar.id;
}

/** 可写的顶层文件夹（managed 文件夹由策略管理，不能改） */
async function topFolders(): Promise<chrome.bookmarks.BookmarkTreeNode[]> {
  const [root] = await chrome.bookmarks.getTree();
  return (root.children ?? []).filter((n) => (n as { folderType?: string }).folderType !== 'managed');
}

export async function countBookmarks(): Promise<number> {
  const [root] = await chrome.bookmarks.getTree();
  const walk = (n: chrome.bookmarks.BookmarkTreeNode): number =>
    (n.url ? 1 : 0) + (n.children ?? []).reduce((s, c) => s + walk(c), 0);
  return walk(root);
}

/** 删光所有顶层文件夹下的内容（顶层文件夹本身不可删），返回删除的直接子节点数 */
export async function clearAll(): Promise<number> {
  let removed = 0;
  for (const top of await topFolders()) {
    for (const child of top.children ?? []) {
      await chrome.bookmarks.removeTree(child.id);
      removed++;
    }
  }
  return removed;
}

/** 先清空再灌入。onProgress(done, total) 每建一项回调一次 */
export async function seedFixture(fx: Fixture, onProgress?: (done: number, total: number) => void): Promise<void> {
  const ops = planOps(fx);
  await clearAll();
  const barId = await bookmarksBarId();
  const ids = new Map<string, string>();
  const parentOf = (key: string | null) => (key === null ? barId : (ids.get(key) as string));
  let done = 0;
  for (const op of ops) {
    if (op.kind === 'folder') {
      const node = await chrome.bookmarks.create({ parentId: parentOf(op.parentKey), title: op.title });
      ids.set(op.key, node.id);
    } else {
      await chrome.bookmarks.create({ parentId: parentOf(op.parentKey), title: op.title, url: op.url });
    }
    onProgress?.(++done, ops.length);
  }
}

interface ExportNode {
  title: string;
  url?: string;
  children?: ExportNode[];
}

/** 规范化导出：只保留 title / url / children，不含 id 和时间戳，按当前顺序 */
export async function exportTree(): Promise<string> {
  const [root] = await chrome.bookmarks.getTree();
  const conv = (n: chrome.bookmarks.BookmarkTreeNode): ExportNode => {
    const out: ExportNode = { title: n.title };
    if (n.url !== undefined) out.url = n.url;
    if (n.children) out.children = n.children.map(conv);
    return out;
  };
  return JSON.stringify(conv(root), null, 2);
}

/** 比较两份导出文本，返回第一处不同的路径；完全一致返回 null */
export function firstDiff(a: string, b: string): string | null {
  if (a === b) return null;
  const walk = (x: unknown, y: unknown, path: string): string | null => {
    if (Array.isArray(x) && Array.isArray(y)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const d = walk(x[i], y[i], `${path}[${i}]`);
        if (d) return d;
      }
      return null;
    }
    if (x && y && typeof x === 'object' && typeof y === 'object') {
      const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])];
      for (const k of keys) {
        const d = walk((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], path ? `${path}.${k}` : k);
        if (d) return d;
      }
      return null;
    }
    return x === y ? null : path || '(root)';
  };
  try {
    return walk(JSON.parse(a), JSON.parse(b), '') ?? '(文本格式不同)';
  } catch {
    return '(无法解析)';
  }
}
