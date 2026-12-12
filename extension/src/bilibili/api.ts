// Bilibili web API 客户端（M3 摸底）。读操作是 GET；写操作默认 dry-run，并且保护在客户端里强制，
// 因为登录的是有真实收藏的账号，不能指望调用方自觉只碰 [test] 收藏夹（红线 7）。
// 登录态靠浏览器自带的 cookie（credentials: 'include'）；写操作要的 csrf 由调用方注入，这里不碰 chrome.cookies。

export interface BiliFolder {
  id: number;
  title: string;
  mediaCount: number;
  isDefault: boolean;
}
export interface BiliItem {
  id: number;
  type: number;
  title: string;
  bvid?: string;
  upperName?: string;
  invalid: boolean;
}

export class BiliError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'BiliError';
  }
}

export interface BiliDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minIntervalMs?: number;
  /** 返回 bili_jct cookie 的值 */
  getCsrf?: () => Promise<string | undefined>;
  /** 默认 true：不传就不会真的写 */
  dryRun?: boolean;
  /** 每个写请求发出前（dry-run 时是「本来会发」）回调一次；params 里的 csrf 已替换成 '<csrf>' */
  onWrite?: (info: { path: string; params: Record<string, string>; dryRun: boolean }) => void;
  /**
   * 之前由我们新建、记在撤销快照里的收藏夹 id，和本实例 createFolder 建出来的同等对待（允许删除）。
   * 撤销常常发生在另一个页面会话里，新实例自己不知道哪些收藏夹是我们建的
   */
  ownedFolderIds?: number[];
}

const BASE = 'https://api.bilibili.com';
const PAGE_SIZE = 20;
const MAX_MOVE_ITEMS = 20;
const CSRF_PLACEHOLDER = '<csrf>';

/** 红线 7：只允许操作名字带 [test] 的收藏夹 */
export function isTestFolder(title: string): boolean {
  return title.includes('[test]');
}

interface Envelope {
  code?: number;
  message?: string;
  data?: any;
}

const SNIPPET_LENGTH = 200;

/** 非 2xx 时带上响应开头一段，412 这类风控拦截只有看到内容才分得清是哪一层拦的 */
async function errorSnippet(res: Response, secret?: string): Promise<string> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return '';
  }
  if (secret) text = text.split(secret).join(CSRF_PLACEHOLDER);
  return text.replace(/[\r\n]+/g, ' ').trim().slice(0, SNIPPET_LENGTH);
}

export function createBiliClient(deps: BiliDeps = {}) {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const minInterval = deps.minIntervalMs ?? 1000;

  // 请求串行：每个请求接在上一个之后，避免并发触发风控
  let chain: Promise<unknown> = Promise.resolve();
  let lastStart: number | null = null;

  async function throttled<T>(task: () => Promise<T>): Promise<T> {
    const run = async () => {
      if (lastStart !== null) {
        const wait = lastStart + minInterval - now();
        if (wait > 0) await sleep(wait);
      }
      lastStart = now();
      return task();
    };
    const result = chain.then(run, run);
    chain = result.catch(() => undefined);
    return result;
  }

  /**
   * 返回整个信封；code 的判断交给调用方（nav 需要容忍 -101）。
   * secret：写请求的 csrf。非 2xx 片段要先替换再截断，否则 csrf 跨在截断点上时会漏出前半段，外层 scrub 认不出来。
   */
  function request(path: string, init: RequestInit = { method: 'GET' }, secret?: string): Promise<Envelope> {
    return throttled(async () => {
      let res: Response;
      try {
        res = await doFetch(`${BASE}${path}`, { ...init, credentials: 'include' });
      } catch (e) {
        throw new BiliError(`无法连接 Bilibili：${e instanceof Error ? e.message : String(e)}`);
      }
      if (!res.ok) {
        const snippet = await errorSnippet(res, secret);
        throw new BiliError(`Bilibili 返回 HTTP ${res.status}${snippet ? `：${snippet}` : ''}`, undefined, res.status);
      }
      let body: Envelope;
      try {
        body = (await res.json()) as Envelope;
      } catch {
        throw new BiliError('Bilibili 返回的不是 JSON', undefined, res.status);
      }
      if (body === null || typeof body !== 'object') {
        throw new BiliError('Bilibili 返回的内容格式不对', undefined, res.status);
      }
      return body;
    });
  }

  function assertOk(body: Envelope): void {
    if (body.code !== 0) {
      throw new BiliError(`Bilibili 报错（code ${body.code}）：${body.message ?? '无说明'}`, body.code);
    }
  }

  const dryRun = deps.dryRun ?? true;
  // 只有本实例真的建出来（或撤销快照里记着是我们建）的收藏夹才允许删，防止误删用户手动建的同名 [test] 收藏夹
  const createdIds = new Set<number>(deps.ownedFolderIds ?? []);

  /** 防止 csrf 经由服务端回显或底层异常混进错误信息 */
  function scrub(e: unknown, csrf: string): unknown {
    if (!(e instanceof Error) || !e.message.includes(csrf)) return e;
    const message = e.message.split(csrf).join(CSRF_PLACEHOLDER);
    return e instanceof BiliError ? new BiliError(message, e.code, e.status) : new BiliError(message);
  }

  /** 保护已经在调用方做完；这里只负责 dry-run、csrf 和回调 */
  async function post(path: string, params: Record<string, string>): Promise<Envelope | undefined> {
    const shown = { ...params, csrf: CSRF_PLACEHOLDER };
    if (dryRun) {
      deps.onWrite?.({ path, params: shown, dryRun: true });
      return undefined;
    }
    const csrf = deps.getCsrf ? await deps.getCsrf() : undefined;
    if (!csrf) throw new BiliError('没有取到 csrf（bili_jct cookie），未发出写请求。请确认已登录并授予了 cookies 权限。');
    deps.onWrite?.({ path, params: shown, dryRun: false });
    try {
      const body = await request(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...params, csrf }),
        },
        csrf,
      );
      assertOk(body);
      return body;
    } catch (e) {
      throw scrub(e, csrf);
    }
  }

  /** 写之前重新拉列表，不信任调用方给的标题 */
  async function requireTestFolder(mid: number, folderId: number, role: string): Promise<BiliFolder> {
    const folders = await client.listFolders(mid);
    const f = folders.find((x) => x.id === folderId);
    if (!f) throw new BiliError(`${role}收藏夹 ${folderId} 不在当前账号的收藏夹列表里，已拒绝写操作`);
    if (!isTestFolder(f.title)) throw new BiliError(`${role}收藏夹 ${folderId} 的名字不带 [test]，已拒绝写操作`);
    return f;
  }

  const client = {
    async nav(): Promise<{ isLogin: boolean; mid?: number }> {
      const body = await request('/x/web-interface/nav');
      // 未登录时 code 为 -101，data 里仍带 isLogin:false
      if (body.data?.isLogin === false) return { isLogin: false };
      assertOk(body);
      if (!body.data?.isLogin) return { isLogin: false };
      const mid = typeof body.data.mid === 'number' ? body.data.mid : undefined;
      return { isLogin: true, mid };
    },

    async listFolders(mid: number): Promise<BiliFolder[]> {
      const body = await request(`/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(String(mid))}`);
      assertOk(body);
      const list: any[] = Array.isArray(body.data?.list) ? body.data.list : [];
      return list.map((f) => ({
        id: Number(f?.id),
        title: String(f?.title ?? ''),
        mediaCount: Number(f?.media_count ?? 0),
        isDefault: (Number(f?.attr ?? 0) & 2) === 0,
      }));
    },

    async listItems(folderId: number, page: number): Promise<{ items: BiliItem[]; hasMore: boolean }> {
      const body = await request(
        `/x/v3/fav/resource/list?media_id=${encodeURIComponent(String(folderId))}&pn=${page}&ps=${PAGE_SIZE}&platform=web`,
      );
      assertOk(body);
      const medias: any[] = Array.isArray(body.data?.medias) ? body.data.medias : [];
      const items = medias.map((m): BiliItem => {
        const title = String(m?.title ?? '');
        return {
          id: Number(m?.id),
          type: Number(m?.type),
          title,
          bvid: typeof m?.bvid === 'string' ? m.bvid : undefined,
          upperName: typeof m?.upper?.name === 'string' ? m.upper.name : undefined,
          invalid: title === '已失效视频',
        };
      });
      return { items, hasMore: body.data?.has_more === true };
    },

    /** 新建私密收藏夹。dry-run 时返回 { id: undefined } */
    async createFolder(title: string): Promise<{ id?: number }> {
      if (!isTestFolder(title)) throw new BiliError('新建的收藏夹名字必须带 [test]，已拒绝写操作');
      const body = await post('/x/v3/fav/folder/add', { title, intro: '', privacy: '1' });
      if (!body) return { id: undefined };
      // 接口字段是凭记忆写的：兼容 data.id 为字符串，拿不到就返回 undefined 让调用方按标题去找
      const id = Number(body.data?.id);
      if (!Number.isSafeInteger(id) || id <= 0) return { id: undefined };
      createdIds.add(id);
      return { id };
    },

    async moveItems(
      mid: number,
      srcFolderId: number,
      dstFolderId: number,
      items: { id: number; type: number }[],
    ): Promise<void> {
      if (items.length === 0) return;
      if (items.length > MAX_MOVE_ITEMS) {
        throw new BiliError(`一次最多移动 ${MAX_MOVE_ITEMS} 条，收到 ${items.length} 条，已拒绝写操作`);
      }
      if (srcFolderId === dstFolderId) throw new BiliError('源收藏夹和目标收藏夹相同，已拒绝写操作');
      await requireTestFolder(mid, srcFolderId, '源');
      await requireTestFolder(mid, dstFolderId, '目标');
      await post('/x/v3/fav/resource/move', {
        src_media_id: String(srcFolderId),
        tar_media_id: String(dstFolderId),
        mid: String(mid),
        resources: items.map((it) => `${it.id}:${it.type}`).join(','),
        platform: 'web',
      });
    },

    /** 只能删本实例用 createFolder 建出来（或经 ownedFolderIds 传入）、而且已经清空的 [test] 收藏夹 */
    async deleteFolder(mid: number, folderId: number): Promise<void> {
      if (!createdIds.has(folderId)) {
        throw new BiliError(`收藏夹 ${folderId} 不是本次用 createFolder 新建的，已拒绝删除`);
      }
      const f = await requireTestFolder(mid, folderId, '要删除的');
      if (f.mediaCount !== 0) {
        throw new BiliError(`收藏夹 ${folderId} 里还有 ${f.mediaCount} 条内容，已拒绝删除`);
      }
      await post('/x/v3/fav/folder/del', { media_ids: String(folderId) });
      createdIds.delete(folderId);
    },
  };
  return client;
}
