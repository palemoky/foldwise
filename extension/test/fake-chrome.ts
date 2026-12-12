// 内存版 chrome.bookmarks / chrome.storage，只模拟测试用得到的真实 Chrome 语义。

interface Node {
  id: string;
  title: string;
  url?: string;
  parentId?: string;
  children?: Node[];
  folderType?: string;
}

export type SeedItem =
  | string // 书签，标题即字符串，url 为 https://<标题>.test/
  | { title: string; url: string }
  | { folder: string; children?: SeedItem[] };

export type LogEntry =
  | { kind: 'bookmarks'; method: 'create' | 'move' | 'remove' | 'removeTree'; args: unknown[] }
  | { kind: 'storage'; area: 'local' | 'session'; method: 'set' | 'remove'; args: unknown[] };

export interface TreeDump {
  id: string;
  title: string;
  url?: string;
  children?: TreeDump[];
}

export interface FakeChromeHandle {
  /** 在 parentId（默认书签栏 '1'）下按顺序追加节点，返回 标题 -> id（标题重复时后者覆盖） */
  seed(items: SeedItem[], parentId?: string): Record<string, string>;
  /** 整棵树的纯数据，可直接 toEqual */
  dump(): TreeDump;
  /** 之后第 n+1 次书签写操作起全部 reject */
  failAfterWrites(n: number): void;
  clearFailures(): void;
  /** 有序日志：成功执行的书签写操作和 storage 写操作放在一起，便于断言先后 */
  writeLog: LogEntry[];
  /** 只看书签写操作 */
  bookmarkWrites(): Extract<LogEntry, { kind: 'bookmarks' }>[];
  storage: { local: Record<string, unknown>; session: Record<string, unknown> };
}

const ROOT_ERR = "Can't modify the root bookmark folders.";

export function installFakeChrome(): FakeChromeHandle {
  let nextId = 3;
  const root: Node = {
    id: '0',
    title: '',
    children: [
      { id: '1', title: 'Bookmarks bar', parentId: '0', children: [], folderType: 'bookmarks-bar' },
      { id: '2', title: 'Other bookmarks', parentId: '0', children: [], folderType: 'other' },
    ],
  };
  const writeLog: LogEntry[] = [];
  let failLimit: number | null = null;
  let writeAttempts = 0;

  const find = (id: string, n: Node = root): Node | undefined => {
    if (n.id === id) return n;
    for (const c of n.children ?? []) {
      const r = find(id, c);
      if (r) return r;
    }
    return undefined;
  };
  const mustFind = (id: string): Node => {
    const n = find(id);
    if (!n) throw new Error("Can't find bookmark for id.");
    return n;
  };
  const isTopLevel = (id: string) => id === '0' || id === '1' || id === '2';
  const isDescendant = (anc: Node, id: string): boolean =>
    (anc.children ?? []).some((c) => c.id === id || isDescendant(c, id));

  const copy = (n: Node, index?: number): chrome.bookmarks.BookmarkTreeNode => {
    const out: Record<string, unknown> = { id: n.id, title: n.title };
    if (n.url !== undefined) out.url = n.url;
    if (n.parentId !== undefined) out.parentId = n.parentId;
    if (index !== undefined) out.index = index;
    if (n.folderType) out.folderType = n.folderType;
    if (n.children) out.children = n.children.map((c, i) => copy(c, i));
    return out as unknown as chrome.bookmarks.BookmarkTreeNode;
  };
  const indexOf = (n: Node) => (n.parentId ? mustFind(n.parentId).children!.indexOf(n) : undefined);
  const copyNode = (n: Node) => copy(n, indexOf(n));

  // 写操作入口：计数、注入失败、再执行
  const write = <T>(method: 'create' | 'move' | 'remove' | 'removeTree', args: unknown[], fn: () => T): Promise<T> => {
    writeAttempts += 1;
    if (failLimit !== null && writeAttempts > failLimit) {
      return Promise.reject(new Error('Injected failure.'));
    }
    try {
      const result = fn();
      writeLog.push({ kind: 'bookmarks', method, args: structuredClone(args) });
      return Promise.resolve(result);
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const read = <T>(fn: () => T): Promise<T> => {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  };

  const bookmarks = {
    getTree: () => read(() => [copy(root)]),
    get: (id: string) => read(() => [copyNode(mustFind(id))]),
    getChildren: (id: string) => read(() => (mustFind(id).children ?? []).map((c, i) => copy(c, i))),
    create: (info: { parentId?: string; title?: string; url?: string; index?: number }) =>
      write('create', [info], () => {
        const parentId = info.parentId ?? '2';
        if (parentId === '0') throw new Error(ROOT_ERR);
        const parent = mustFind(parentId);
        if (!parent.children) throw new Error('Parent is not a folder.');
        const index = info.index ?? parent.children.length;
        if (index < 0 || index > parent.children.length) throw new Error('Index out of bounds.');
        const node: Node = { id: String(nextId++), title: info.title ?? '', parentId };
        if (info.url !== undefined) node.url = info.url;
        else node.children = [];
        parent.children.splice(index, 0, node);
        return copyNode(node);
      }),
    move: (id: string, dest: { parentId?: string; index?: number }) =>
      write('move', [id, dest], () => {
        if (isTopLevel(id) || dest.parentId === '0') throw new Error(ROOT_ERR);
        const node = mustFind(id);
        const newParent = mustFind(dest.parentId ?? node.parentId!);
        if (!newParent.children) throw new Error('Parent is not a folder.');
        if (newParent === node || isDescendant(node, newParent.id)) {
          throw new Error("Can't move a folder to its descendant.");
        }
        const oldParent = mustFind(node.parentId!);
        const oldIdx = oldParent.children!.indexOf(node);
        // 先取出再按 index 插入
        oldParent.children!.splice(oldIdx, 1);
        const index = dest.index ?? newParent.children.length;
        if (index < 0 || index > newParent.children.length) {
          oldParent.children!.splice(oldIdx, 0, node);
          throw new Error('Index out of bounds.');
        }
        newParent.children.splice(index, 0, node);
        node.parentId = newParent.id;
        return copyNode(node);
      }),
    remove: (id: string) =>
      write('remove', [id], () => {
        if (isTopLevel(id)) throw new Error(ROOT_ERR);
        const node = mustFind(id);
        if (node.children && node.children.length > 0) {
          throw new Error("Can't remove non-empty folder (use recursive removal instead).");
        }
        const p = mustFind(node.parentId!);
        p.children!.splice(p.children!.indexOf(node), 1);
      }),
    removeTree: (id: string) =>
      write('removeTree', [id], () => {
        if (isTopLevel(id)) throw new Error(ROOT_ERR);
        const node = mustFind(id);
        const p = mustFind(node.parentId!);
        p.children!.splice(p.children!.indexOf(node), 1);
      }),
    onCreated: { addListener() {}, removeListener() {} },
    onRemoved: { addListener() {}, removeListener() {} },
    onChanged: { addListener() {}, removeListener() {} },
    onMoved: { addListener() {}, removeListener() {} },
  };

  const makeStorage = (area: 'local' | 'session') => {
    const data: Record<string, unknown> = {};
    return {
      data,
      api: {
        get: async (keys?: string | string[] | Record<string, unknown> | null) => {
          const out: Record<string, unknown> = {};
          if (keys == null) {
            for (const k of Object.keys(data)) out[k] = structuredClone(data[k]);
          } else if (typeof keys === 'string' || Array.isArray(keys)) {
            for (const k of typeof keys === 'string' ? [keys] : keys) {
              if (k in data) out[k] = structuredClone(data[k]);
            }
          } else {
            for (const [k, def] of Object.entries(keys)) out[k] = structuredClone(k in data ? data[k] : def);
          }
          return out;
        },
        set: async (obj: Record<string, unknown>) => {
          const cloned = structuredClone(obj);
          Object.assign(data, cloned);
          writeLog.push({ kind: 'storage', area, method: 'set', args: [cloned] });
        },
        remove: async (keys: string | string[]) => {
          const list = typeof keys === 'string' ? [keys] : keys;
          for (const k of list) delete data[k];
          writeLog.push({ kind: 'storage', area, method: 'remove', args: [list] });
        },
      },
    };
  };
  const local = makeStorage('local');
  const session = makeStorage('session');

  (globalThis as unknown as { chrome: unknown }).chrome = {
    bookmarks,
    storage: { local: local.api, session: session.api },
  };

  // seed / dump 直接操作内部树，不进写日志也不受失败注入影响
  const seedInto = (items: SeedItem[], parent: Node, ids: Record<string, string>) => {
    for (const item of items) {
      let node: Node;
      if (typeof item === 'string') {
        node = { id: String(nextId++), title: item, url: `https://${item}.test/`, parentId: parent.id };
        ids[item] = node.id;
      } else if ('folder' in item) {
        node = { id: String(nextId++), title: item.folder, parentId: parent.id, children: [] };
        ids[item.folder] = node.id;
        seedInto(item.children ?? [], node, ids);
      } else {
        node = { id: String(nextId++), title: item.title, url: item.url, parentId: parent.id };
        ids[item.title] = node.id;
      }
      parent.children!.push(node);
    }
  };
  const dumpNode = (n: Node): TreeDump => {
    const out: TreeDump = { id: n.id, title: n.title };
    if (n.url !== undefined) out.url = n.url;
    if (n.children) out.children = n.children.map(dumpNode);
    return out;
  };

  return {
    seed(items, parentId = '1') {
      const ids: Record<string, string> = {};
      seedInto(items, mustFind(parentId), ids);
      return ids;
    },
    dump: () => dumpNode(root),
    failAfterWrites(n) {
      failLimit = n;
      writeAttempts = 0;
    },
    clearFailures() {
      failLimit = null;
    },
    writeLog,
    bookmarkWrites: () => writeLog.filter((e): e is Extract<LogEntry, { kind: 'bookmarks' }> => e.kind === 'bookmarks'),
    storage: { local: local.data, session: session.data },
  };
}
