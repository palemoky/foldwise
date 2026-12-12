// 内存版 B 站 HTTP 接口：接在真实的 createBiliClient 后面，这样写范围（scope）、ownedFolderIds 这些保护是真的在起作用。
// 行为和 bilibili-organize.test.ts 里的 fakeBili 一致：每页 20 条，移动的视频插到目标收藏夹最前面。

export interface FakeHttpItem {
  id: number;
  type: number;
  title: string;
  bvid?: string;
  invalid?: boolean;
}

export interface FakeHttpFolder {
  id: number;
  title: string;
  items: FakeHttpItem[];
  isDefault?: boolean;
}

export interface FakeRequest {
  method: string;
  path: string;
  params: Record<string, string>;
}

const PAGE = 20;

export function fakeBiliHttp(initial: FakeHttpFolder[], options: { mid?: number; loggedIn?: boolean } = {}) {
  const mid = options.mid ?? 4242;
  const folders = new Map<number, { title: string; items: FakeHttpItem[]; isDefault: boolean }>();
  for (const f of initial) {
    folders.set(f.id, { title: f.title, items: f.items.map((i) => ({ ...i })), isDefault: !!f.isDefault });
  }
  const requests: FakeRequest[] = [];
  let nextId = 1000;
  let loggedIn = options.loggedIn ?? true;
  /** 某类写请求要不要失败（返回 code != 0） */
  const failWrites = new Set<string>();

  const ok = (data: unknown) => ({ code: 0, message: '0', data });
  const err = (message: string) => ({ code: -400, message });

  function handle(method: string, path: string, params: Record<string, string>): unknown {
    if (path === '/x/web-interface/nav') {
      return loggedIn ? ok({ isLogin: true, mid }) : { code: -101, message: '账号未登录', data: { isLogin: false } };
    }
    if (path === '/x/v3/fav/folder/created/list-all') {
      return ok({
        list: [...folders].map(([id, f]) => ({
          id,
          title: f.title,
          media_count: f.items.length,
          attr: f.isDefault ? 0 : 2,
        })),
      });
    }
    if (path === '/x/v3/fav/resource/list') {
      const f = folders.get(Number(params.media_id));
      if (!f) return err('收藏夹不存在');
      const page = Number(params.pn);
      const slice = f.items.slice((page - 1) * PAGE, page * PAGE);
      return ok({
        medias: slice.map((it) => ({ id: it.id, type: it.type, title: it.invalid ? '已失效视频' : it.title, bvid: it.bvid })),
        has_more: page * PAGE < f.items.length,
      });
    }
    if (method !== 'POST') return err(`未知接口 ${path}`);
    if (failWrites.has(path)) return err('模拟失败');
    if (path === '/x/v3/fav/folder/add') {
      const id = nextId++;
      folders.set(id, { title: params.title, items: [], isDefault: false });
      return ok({ id });
    }
    if (path === '/x/v3/fav/resource/move') {
      const src = folders.get(Number(params.src_media_id));
      const dst = folders.get(Number(params.tar_media_id));
      if (!src || !dst) return err('收藏夹不存在');
      const moved: FakeHttpItem[] = [];
      for (const r of params.resources.split(',')) {
        const [id, type] = r.split(':').map(Number);
        const i = src.items.findIndex((x) => x.id === id && x.type === type);
        if (i >= 0) moved.push(...src.items.splice(i, 1));
      }
      dst.items.unshift(...moved);
      return ok(null);
    }
    if (path === '/x/v3/fav/folder/del') {
      for (const id of params.media_ids.split(',').map(Number)) folders.delete(id);
      return ok(null);
    }
    return err(`未知接口 ${path}`);
  }

  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const params: Record<string, string> = {};
    url.searchParams.forEach((v, k) => (params[k] = v));
    if (init?.body) new URLSearchParams(String(init.body)).forEach((v, k) => (params[k] = v));
    requests.push({ method, path: url.pathname, params });
    return new Response(JSON.stringify(handle(method, url.pathname, params)), { status: 200 });
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    mid,
    folders,
    requests,
    /** 写请求（POST） */
    writes: () => requests.filter((r) => r.method === 'POST'),
    /** 读过内容的收藏夹 id */
    itemReads: () => new Set(requests.filter((r) => r.path === '/x/v3/fav/resource/list').map((r) => Number(r.params.media_id))),
    /** 每个收藏夹的内容集合（排序后的 id:type） */
    contents: () =>
      Object.fromEntries([...folders].map(([id, f]) => [id, f.items.map((i) => `${i.id}:${i.type}`).sort()])) as Record<
        number,
        string[]
      >,
    setLoggedIn: (v: boolean) => (loggedIn = v),
    failWrite: (path: string) => failWrites.add(path),
    allowWrites: () => failWrites.clear(),
  };
}

export const vids = (start: number, n: number, prefix = 'v'): FakeHttpItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: start + i, type: 2, title: `${prefix}${start + i}`, bvid: `BV${start + i}` }));
