import { describe, expect, it } from 'vitest';
import {
  BiliError,
  createBiliClient,
  intersectScopes,
  isTestFolder,
  selectedScope,
  testScope,
  type BiliWriteScope,
} from '../src/bilibili/api';

type Call = { url: string; init?: RequestInit };

function setup(responder: (url: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let t = 10_000;
  const client = createBiliClient({
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return responder(url);
    }) as unknown as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
  });
  return { client, calls, sleeps, advance: (ms: number) => (t += ms) };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('nav', () => {
  it('已登录返回 mid', async () => {
    const { client } = setup(() => json({ code: 0, data: { isLogin: true, mid: 42 } }));
    expect(await client.nav()).toEqual({ isLogin: true, mid: 42 });
  });
  it('未登录（code -101）不抛错', async () => {
    const { client } = setup(() => json({ code: -101, message: '账号未登录', data: { isLogin: false } }));
    expect(await client.nav()).toEqual({ isLogin: false });
  });
});

describe('listFolders', () => {
  it('解析字段与默认收藏夹', async () => {
    const { client, calls } = setup(() =>
      json({
        code: 0,
        data: {
          list: [
            { id: 1, title: '默认收藏夹', media_count: 3, attr: 0 },
            { id: 2, title: '[test] a', media_count: 5, attr: 2 },
          ],
        },
      }),
    );
    expect(await client.listFolders(7)).toEqual([
      { id: 1, title: '默认收藏夹', mediaCount: 3, isDefault: true },
      { id: 2, title: '[test] a', mediaCount: 5, isDefault: false },
    ]);
    expect(calls[0].url).toContain('up_mid=7');
  });
  it('data 或 list 为 null 返回空数组', async () => {
    expect(await setup(() => json({ code: 0, data: null })).client.listFolders(1)).toEqual([]);
    expect(await setup(() => json({ code: 0, data: { list: null } })).client.listFolders(1)).toEqual([]);
  });
});

describe('listItems', () => {
  it('解析条目、失效标记和 hasMore', async () => {
    const { client, calls } = setup(() =>
      json({
        code: 0,
        data: {
          medias: [
            { id: 1, type: 2, title: 'ok', bvid: 'BV1', upper: { name: 'up' } },
            { id: 2, type: 2, title: '已失效视频' },
          ],
          has_more: true,
        },
      }),
    );
    const r = await client.listItems(9, 2);
    expect(r.hasMore).toBe(true);
    expect(r.items).toEqual([
      { id: 1, type: 2, title: 'ok', bvid: 'BV1', upperName: 'up', invalid: false },
      { id: 2, type: 2, title: '已失效视频', bvid: undefined, upperName: undefined, invalid: true },
    ]);
    expect(calls[0].url).toContain('media_id=9');
    expect(calls[0].url).toContain('pn=2');
    expect(calls[0].url).toContain('ps=20');
  });
  it('medias 为 null', async () => {
    const { client } = setup(() => json({ code: 0, data: { medias: null, has_more: false } }));
    expect(await client.listItems(1, 1)).toEqual({ items: [], hasMore: false });
  });
});

describe('错误', () => {
  it('code 非 0 抛 BiliError 并带 code', async () => {
    const { client } = setup(() => json({ code: -400, message: '请求错误' }));
    const err = await client.listFolders(1).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.code).toBe(-400);
    expect(err.message).toContain('-400');
    expect(err.message).toContain('请求错误');
  });
  it('HTTP 500 带 status', async () => {
    const { client } = setup(() => new Response('oops', { status: 500 }));
    const err = await client.nav().catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.status).toBe(500);
  });
  it('HTTP 非 2xx 时 message 带响应开头的片段，去掉换行并截到 200 字', async () => {
    const body = `<html>\n<p>412 拦截</p>\r\n${'x'.repeat(300)}`;
    const { client } = setup(() => new Response(body, { status: 412 }));
    const err = await client.nav().catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.status).toBe(412);
    expect(err.message.startsWith('Bilibili 返回 HTTP 412：<html> <p>412 拦截</p> x')).toBe(true);
    expect(err.message).not.toMatch(/[\r\n]/);
    const snippet = err.message.slice(err.message.indexOf('：') + 1);
    expect(snippet).toHaveLength(200);
  });
  it('HTTP 非 2xx 且响应体为空时只写状态码', async () => {
    const { client } = setup(() => new Response(null, { status: 412 }));
    const err = await client.nav().catch((e) => e);
    expect(err.message).toBe('Bilibili 返回 HTTP 412');
  });
  it('HTTP 非 2xx 读响应体失败时忽略片段', async () => {
    const res = new Response('x', { status: 503 });
    Object.defineProperty(res, 'text', { value: () => Promise.reject(new Error('stream broken')) });
    const { client } = setup(() => res);
    const err = await client.nav().catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.message).toBe('Bilibili 返回 HTTP 503');
    expect(err.status).toBe(503);
  });
  it('非 JSON 响应', async () => {
    const { client } = setup(() => new Response('<html>', { status: 200 }));
    const err = await client.nav().catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.status).toBe(200);
  });
});

describe('请求形态与限速', () => {
  it('都是 GET 且带 credentials: include', async () => {
    const { client, calls } = setup(() => json({ code: 0, data: { isLogin: true, mid: 1, list: [], medias: [] } }));
    await client.nav();
    await client.listFolders(1);
    await client.listItems(1, 1);
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.init?.method).toBe('GET');
      expect(c.init?.credentials).toBe('include');
    }
  });
  it('相邻请求至少间隔 minIntervalMs', async () => {
    const { client, sleeps, advance } = setup(() => json({ code: 0, data: { isLogin: true, mid: 1 } }));
    await client.nav();
    expect(sleeps).toEqual([]);
    advance(300);
    await client.nav();
    expect(sleeps).toEqual([700]);
    await client.nav();
    expect(sleeps).toEqual([700, 1000]);
  });
  it('并发调用也串行', async () => {
    const { client, sleeps } = setup(() => json({ code: 0, data: { isLogin: true, mid: 1 } }));
    await Promise.all([client.nav(), client.nav(), client.nav()]);
    expect(sleeps).toEqual([1000, 1000]);
  });
});

describe('isTestFolder', () => {
  it('只认 [test]', () => {
    expect(isTestFolder('[test] 学习')).toBe(true);
    expect(isTestFolder('test')).toBe(false);
    expect(isTestFolder('Test')).toBe(false);
    expect(isTestFolder('')).toBe(false);
  });
});

// ---- 写操作 ----

const CSRF = 'secret-csrf-value-123';
const MID = 4242;

type Folder = { id: number; title: string; media_count: number; attr?: number };

/** 假 Bilibili：GET 返回收藏夹列表，POST 按 path 返回结果；记录所有请求 */
function writeSetup(opts: {
  folders?: Folder[];
  dryRun?: boolean;
  csrf?: string | undefined;
  noCsrf?: boolean;
  postResponse?: (path: string) => unknown;
  ownedFolderIds?: number[];
  scope?: BiliWriteScope;
}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const writes: { path: string; params: Record<string, string>; dryRun: boolean }[] = [];
  let folders: Folder[] = opts.folders ?? [];
  let t = 10_000;
  const deps: Parameters<typeof createBiliClient>[0] = {
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const path = new URL(url).pathname;
      if (init?.method === 'POST') {
        const body = opts.postResponse?.(path) ?? { code: 0, data: path.endsWith('/folder/add') ? { id: 900 } : 0 };
        return json(body);
      }
      return json({ code: 0, data: { list: folders } });
    }) as unknown as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    now: () => t,
    onWrite: (info) => writes.push(info),
  };
  if (opts.dryRun !== undefined) deps.dryRun = opts.dryRun;
  if (opts.ownedFolderIds) deps.ownedFolderIds = opts.ownedFolderIds;
  if (opts.scope) deps.scope = opts.scope;
  if (!opts.noCsrf) deps.getCsrf = async () => ('csrf' in opts ? opts.csrf : CSRF);
  const client = createBiliClient(deps);
  const posts = () => calls.filter((c) => c.init?.method === 'POST');
  const setFolders = (f: Folder[]) => (folders = f);
  return { client, calls, posts, writes, sleeps, setFolders };
}

const bodyOf = (c: Call) => new URLSearchParams(String(c.init?.body));
const TEST_A: Folder = { id: 11, title: '[test] a', media_count: 3, attr: 2 };
const TEST_B: Folder = { id: 12, title: '[test] b', media_count: 0, attr: 2 };
const REAL: Folder = { id: 13, title: '真实收藏', media_count: 8, attr: 2 };
const NEW_TEMP: Folder = { id: 900, title: '[test] 摸底临时', media_count: 0, attr: 2 };

describe('写操作：默认 dry-run', () => {
  it('不传 dryRun 时一个 POST 都不发，onWrite 收到 dryRun: true', async () => {
    const { client, posts, writes } = writeSetup({ folders: [TEST_A, TEST_B] });
    expect(await client.createFolder('[test] 临时')).toEqual({ id: undefined });
    await client.moveItems(MID, 11, 12, [{ id: 1, type: 2 }]);
    expect(posts()).toHaveLength(0);
    expect(writes.map((w) => [w.path, w.dryRun])).toEqual([
      ['/x/v3/fav/folder/add', true],
      ['/x/v3/fav/resource/move', true],
    ]);
  });
  it('dry-run 不调 getCsrf', async () => {
    let called = 0;
    const client = createBiliClient({
      fetch: (async () => json({ code: 0 })) as unknown as typeof fetch,
      getCsrf: async () => {
        called++;
        return CSRF;
      },
    });
    await client.createFolder('[test] x');
    expect(called).toBe(0);
  });
  it('dry-run 建的收藏夹不记入可删除集合', async () => {
    const { client, posts } = writeSetup({ folders: [TEST_A, NEW_TEMP] });
    await client.createFolder('[test] 摸底临时');
    const err = await client.deleteFolder(MID, 900).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(posts()).toHaveLength(0);
  });
});

describe('写操作：请求形态', () => {
  it('createFolder', async () => {
    const { client, posts, writes } = writeSetup({ dryRun: false });
    expect(await client.createFolder('[test] 临时')).toEqual({ id: 900 });
    const [p] = posts();
    expect(p.url).toBe('https://api.bilibili.com/x/v3/fav/folder/add');
    expect(p.init?.method).toBe('POST');
    expect(p.init?.credentials).toBe('include');
    expect((p.init?.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(bodyOf(p))).toEqual({ title: '[test] 临时', intro: '', privacy: '1', csrf: CSRF });
    expect(writes).toEqual([
      {
        path: '/x/v3/fav/folder/add',
        params: { title: '[test] 临时', intro: '', privacy: '1', csrf: '<csrf>' },
        dryRun: false,
      },
    ]);
  });
  it('createFolder 宽容解析 id：字符串可用，缺失返回 undefined', async () => {
    const a = writeSetup({ dryRun: false, postResponse: () => ({ code: 0, data: { id: '77' } }) });
    expect(await a.client.createFolder('[test] x')).toEqual({ id: 77 });
    const b = writeSetup({ dryRun: false, postResponse: () => ({ code: 0, data: null }) });
    expect(await b.client.createFolder('[test] x')).toEqual({ id: undefined });
  });
  it('moveItems', async () => {
    const { client, posts } = writeSetup({ dryRun: false, folders: [TEST_A, TEST_B, REAL] });
    await client.moveItems(MID, 11, 12, [
      { id: 1, type: 2 },
      { id: 5, type: 12 },
    ]);
    const [p] = posts();
    expect(p.url).toBe('https://api.bilibili.com/x/v3/fav/resource/move');
    expect(p.init?.method).toBe('POST');
    expect(p.init?.credentials).toBe('include');
    expect(Object.fromEntries(bodyOf(p))).toEqual({
      src_media_id: '11',
      tar_media_id: '12',
      mid: String(MID),
      resources: '1:2,5:12',
      platform: 'web',
      csrf: CSRF,
    });
  });
  it('moveItems 空列表直接返回，什么请求都不发', async () => {
    const { client, calls } = writeSetup({ dryRun: false, folders: [TEST_A, TEST_B] });
    await client.moveItems(MID, 11, 12, []);
    expect(calls).toHaveLength(0);
  });
  it('deleteFolder 删本实例建的空 [test] 收藏夹', async () => {
    const { client, posts, setFolders } = writeSetup({ dryRun: false });
    const { id } = await client.createFolder('[test] 摸底临时');
    setFolders([TEST_A, NEW_TEMP]);
    await client.deleteFolder(MID, id!);
    const p = posts()[1];
    expect(p.url).toBe('https://api.bilibili.com/x/v3/fav/folder/del');
    expect(p.init?.method).toBe('POST');
    expect(p.init?.credentials).toBe('include');
    expect(Object.fromEntries(bodyOf(p))).toEqual({ media_ids: '900', csrf: CSRF });
  });
});

describe('写操作：ownedFolderIds', () => {
  it('传入的 id 和本实例新建的同等对待：新实例可以删快照里记着的空 [test] 收藏夹', async () => {
    const { client, posts } = writeSetup({ dryRun: false, folders: [TEST_A, NEW_TEMP], ownedFolderIds: [900] });
    await client.deleteFolder(MID, 900);
    const [p] = posts();
    expect(p.url).toBe('https://api.bilibili.com/x/v3/fav/folder/del');
    expect(Object.fromEntries(bodyOf(p))).toEqual({ media_ids: '900', csrf: CSRF });
  });
});

describe('写操作：保护（都不发 POST）', () => {
  async function expectRejected(run: (s: ReturnType<typeof writeSetup>) => Promise<unknown>, folders: Folder[]) {
    const s = writeSetup({ dryRun: false, folders });
    const err = await run(s).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
    return err as BiliError;
  }
  const one = [{ id: 1, type: 2 }];

  it('createFolder 标题不带 [test]', async () => {
    await expectRejected((s) => s.client.createFolder('临时'), []);
  });
  it('src 不带 [test]', async () => {
    await expectRejected((s) => s.client.moveItems(MID, 13, 12, one), [TEST_A, TEST_B, REAL]);
  });
  it('dst 不带 [test]', async () => {
    await expectRejected((s) => s.client.moveItems(MID, 11, 13, one), [TEST_A, TEST_B, REAL]);
  });
  it('src 不在列表里', async () => {
    await expectRejected((s) => s.client.moveItems(MID, 99, 12, one), [TEST_A, TEST_B]);
  });
  it('dst 不在列表里', async () => {
    await expectRejected((s) => s.client.moveItems(MID, 11, 99, one), [TEST_A, TEST_B]);
  });
  it('src === dst', async () => {
    await expectRejected((s) => s.client.moveItems(MID, 11, 11, one), [TEST_A]);
  });
  it('超过 20 条', async () => {
    const items = Array.from({ length: 21 }, (_, i) => ({ id: i + 1, type: 2 }));
    await expectRejected((s) => s.client.moveItems(MID, 11, 12, items), [TEST_A, TEST_B]);
  });
  it('deleteFolder 不是本实例建的 id', async () => {
    await expectRejected((s) => s.client.deleteFolder(MID, 12), [TEST_A, TEST_B]);
  });
  it('deleteFolder 非空收藏夹', async () => {
    const s = writeSetup({ dryRun: false });
    await s.client.createFolder('[test] 摸底临时');
    s.setFolders([{ ...NEW_TEMP, media_count: 1 }]);
    const err = await s.client.deleteFolder(MID, 900).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(1); // 只有 createFolder 那一个
  });
  it('deleteFolder 时标题已被改成不带 [test]', async () => {
    const s = writeSetup({ dryRun: false });
    await s.client.createFolder('[test] 摸底临时');
    s.setFolders([{ ...NEW_TEMP, title: '摸底临时' }]);
    const err = await s.client.deleteFolder(MID, 900).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(1);
  });
  it('deleteFolder 时收藏夹已不在列表里', async () => {
    const s = writeSetup({ dryRun: false });
    await s.client.createFolder('[test] 摸底临时');
    s.setFolders([TEST_A]);
    const err = await s.client.deleteFolder(MID, 900).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(1);
  });
  it('ownedFolderIds 不放宽其余保护：非空、不带 [test]、不在列表里都拒绝', async () => {
    const a = writeSetup({ dryRun: false, folders: [{ ...NEW_TEMP, title: '摸底临时' }], ownedFolderIds: [900] });
    expect(await a.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    const b = writeSetup({ dryRun: false, folders: [{ ...NEW_TEMP, media_count: 2 }], ownedFolderIds: [900] });
    expect(await b.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    const c = writeSetup({ dryRun: false, folders: [TEST_A], ownedFolderIds: [900] });
    expect(await c.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    for (const s of [a, b, c]) expect(s.posts()).toHaveLength(0);
  });
  it('ownedFolderIds 之外的 id 照样拒绝删除', async () => {
    const s = writeSetup({ dryRun: false, folders: [TEST_B, NEW_TEMP], ownedFolderIds: [900] });
    expect(await s.client.deleteFolder(MID, 12).catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(0);
  });
  it('ownedFolderIds 在 dry-run 下也不发 POST', async () => {
    const s = writeSetup({ folders: [NEW_TEMP], ownedFolderIds: [900] });
    await s.client.deleteFolder(MID, 900);
    expect(s.posts()).toHaveLength(0);
    expect(s.writes.map((w) => [w.path, w.dryRun])).toEqual([['/x/v3/fav/folder/del', true]]);
  });
  it('dry-run 下保护照样执行', async () => {
    const s = writeSetup({ folders: [TEST_A, REAL] });
    const err = await s.client.moveItems(MID, 11, 13, one).catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(s.writes).toHaveLength(0);
  });
});

describe('写操作：selectedScope', () => {
  const A: Folder = { id: 11, title: '学习', media_count: 3, attr: 2 };
  const B: Folder = { id: 12, title: '做饭', media_count: 0, attr: 2 };
  const C: Folder = { id: 13, title: '没勾选的', media_count: 5, attr: 2 };
  const NEW: Folder = { id: 900, title: '音乐', media_count: 0, attr: 2 };
  const one = [{ id: 1, type: 2 }];
  const setupSel = (extra: Partial<Parameters<typeof writeSetup>[0]> = {}) =>
    writeSetup({ dryRun: false, folders: [A, B, C], scope: selectedScope([11, 12]), ...extra });

  it('勾选的收藏夹之间可以移动，名字不需要带 [test]', async () => {
    const s = setupSel();
    await s.client.moveItems(MID, 11, 12, one);
    await s.client.moveItems(MID, 12, 11, one);
    expect(s.posts()).toHaveLength(2);
  });
  it('未勾选的作为源或目标都被拒绝，不发 POST，错误信息带 reason', async () => {
    for (const [src, dst] of [
      [13, 12],
      [11, 13],
    ]) {
      const s = setupSel();
      const err = await s.client.moveItems(MID, src, dst, one).catch((e) => e);
      expect(err).toBeInstanceOf(BiliError);
      expect(err.message).toContain('不在这次勾选的收藏夹里');
      expect(s.posts()).toHaveLength(0);
      expect(s.writes).toHaveLength(0);
    }
  });
  it('名字不带 [test] 也能新建；空白名字拒绝', async () => {
    const s = setupSel();
    expect(await s.client.createFolder('音乐')).toEqual({ id: 900 });
    expect(await s.client.createFolder('  ').catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(1);
  });
  it('本实例新建的收藏夹可以作为移动目标，清空后可以删', async () => {
    const s = setupSel();
    const { id } = await s.client.createFolder('音乐');
    s.setFolders([A, B, C, { ...NEW, media_count: 0 }]);
    await s.client.moveItems(MID, 11, id!, one);
    await s.client.moveItems(MID, id!, 12, one);
    await s.client.deleteFolder(MID, id!);
    expect(s.posts().map((p) => new URL(p.url).pathname)).toEqual([
      '/x/v3/fav/folder/add',
      '/x/v3/fav/resource/move',
      '/x/v3/fav/resource/move',
      '/x/v3/fav/folder/del',
    ]);
  });
  it('ownedFolderIds 里的可以删；勾选了但不是我们建的不能删', async () => {
    const s = setupSel({ folders: [A, B, C, NEW], ownedFolderIds: [900] });
    await s.client.deleteFolder(MID, 900);
    expect(await s.client.deleteFolder(MID, 12).catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(1);
  });
  it('ownedFolderIds 不放宽其余保护：非空、不在列表里都拒绝', async () => {
    const a = setupSel({ folders: [A, { ...NEW, media_count: 1 }], ownedFolderIds: [900] });
    expect(await a.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    const b = setupSel({ folders: [A], ownedFolderIds: [900] });
    expect(await b.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    for (const s of [a, b]) expect(s.posts()).toHaveLength(0);
  });
  it('构造后再改传入的集合不影响范围', async () => {
    const ids = new Set([11, 12]);
    const s = writeSetup({ dryRun: false, folders: [A, B, C], scope: selectedScope(ids) });
    ids.add(13);
    expect(await s.client.moveItems(MID, 11, 13, one).catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(0);
  });
  it('dry-run 下保护照样执行', async () => {
    const s = setupSel({ dryRun: true });
    expect(await s.client.moveItems(MID, 11, 13, one).catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.writes).toHaveLength(0);
    await s.client.moveItems(MID, 11, 12, one);
    expect(s.writes.map((w) => [w.path, w.dryRun])).toEqual([['/x/v3/fav/resource/move', true]]);
    expect(s.posts()).toHaveLength(0);
  });
});

describe('写操作：intersectScopes', () => {
  const scope = intersectScopes(selectedScope([11, 13]), testScope);
  const one = [{ id: 1, type: 2 }];

  it('勾选并且带 [test] 才能移动', async () => {
    const ok = writeSetup({ dryRun: false, folders: [TEST_A, TEST_B, REAL], scope: intersectScopes(selectedScope([11, 12]), testScope) });
    await ok.client.moveItems(MID, 11, 12, one);
    expect(ok.posts()).toHaveLength(1);
    // 13 勾选了但不带 [test]；12 带 [test] 但没勾选
    for (const [src, dst] of [
      [11, 13],
      [11, 12],
    ]) {
      const s = writeSetup({ dryRun: false, folders: [TEST_A, TEST_B, REAL], scope });
      expect(await s.client.moveItems(MID, src, dst, one).catch((e) => e)).toBeInstanceOf(BiliError);
      expect(s.posts()).toHaveLength(0);
    }
  });
  it('新建的名字两边都要满足', async () => {
    const s = writeSetup({ dryRun: false, scope });
    expect(await s.client.createFolder('学习').catch((e) => e)).toBeInstanceOf(BiliError);
    expect(await s.client.createFolder(' ').catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(0);
    expect(await s.client.createFolder('[test] 学习')).toEqual({ id: 900 });
  });
  it('我们新建的也要带 [test] 才能删', async () => {
    const s = writeSetup({ dryRun: false, scope, ownedFolderIds: [900] });
    s.setFolders([{ ...NEW_TEMP, title: '摸底临时' }]);
    expect(await s.client.deleteFolder(MID, 900).catch((e) => e)).toBeInstanceOf(BiliError);
    s.setFolders([NEW_TEMP]);
    await s.client.deleteFolder(MID, 900);
    expect(s.posts()).toHaveLength(1);
  });
});

describe('写操作：默认 scope 是 testScope', () => {
  it('不传 scope 时我们新建的收藏夹也要带 [test]（createdByUs 不放宽）', async () => {
    const s = writeSetup({ dryRun: false, folders: [TEST_A, { ...NEW_TEMP, title: '摸底临时' }], ownedFolderIds: [900] });
    expect(await s.client.moveItems(MID, 11, 900, [{ id: 1, type: 2 }]).catch((e) => e)).toBeInstanceOf(BiliError);
    expect(s.posts()).toHaveLength(0);
  });
});

describe('写操作：csrf 与错误', () => {
  it('非 dry-run 取不到 csrf 时抛错且不发 POST', async () => {
    for (const s of [writeSetup({ dryRun: false, noCsrf: true }), writeSetup({ dryRun: false, csrf: '' })]) {
      const err = await s.client.createFolder('[test] x').catch((e) => e);
      expect(err).toBeInstanceOf(BiliError);
      expect(err.message).toContain('csrf');
      // csrf 是在 B 站标签页里读的，跟 cookies 权限无关
      expect(err.message).not.toContain('cookies 权限');
      expect(s.posts()).toHaveLength(0);
      expect(s.writes).toHaveLength(0);
    }
  });
  it('code 非 0 抛 BiliError', async () => {
    const s = writeSetup({ dryRun: false, postResponse: () => ({ code: -111, message: 'csrf 校验失败' }) });
    const err = await s.client.createFolder('[test] x').catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.code).toBe(-111);
  });
  it('csrf 的值不出现在 onWrite 参数和错误信息里（即使服务端回显）', async () => {
    const s = writeSetup({
      dryRun: false,
      folders: [TEST_A, TEST_B],
      postResponse: () => ({ code: -111, message: `bad csrf ${CSRF}` }),
    });
    const errs = [
      await s.client.createFolder('[test] x').catch((e) => e),
      await s.client.moveItems(MID, 11, 12, [{ id: 1, type: 2 }]).catch((e) => e),
      await s.client.createFolder('不带').catch((e) => e),
    ];
    for (const e of errs) {
      expect(e).toBeInstanceOf(BiliError);
      expect(e.message).not.toContain(CSRF);
    }
    expect(JSON.stringify(s.writes)).not.toContain(CSRF);
    expect(s.writes.every((w) => w.params.csrf === '<csrf>')).toBe(true);
  });
  it('写请求 HTTP 非 2xx 时片段里的 csrf 被替换，包括跨在 200 字截断点上的', async () => {
    for (const body of [`rejected ${CSRF}`, `${'y'.repeat(190)}${CSRF}tail`]) {
      const client = createBiliClient({
        dryRun: false,
        getCsrf: async () => CSRF,
        fetch: (async () => new Response(body, { status: 412 })) as unknown as typeof fetch,
      });
      const err = await client.createFolder('[test] x').catch((e) => e);
      expect(err).toBeInstanceOf(BiliError);
      expect(err.status).toBe(412);
      expect(err.message).toContain('HTTP 412：');
      expect(err.message).not.toContain(CSRF);
      // 截断点上不能留下 csrf 的前半段
      expect(err.message).not.toContain(CSRF.slice(0, 10));
    }
  });
  it('fetch 抛出的异常里带 csrf 也会被替换', async () => {
    const client = createBiliClient({
      dryRun: false,
      getCsrf: async () => CSRF,
      fetch: (async () => {
        throw new Error(`network down ${CSRF}`);
      }) as unknown as typeof fetch,
    });
    const err = await client.createFolder('[test] x').catch((e) => e);
    expect(err).toBeInstanceOf(BiliError);
    expect(err.message).not.toContain(CSRF);
  });
});

describe('写操作：限速', () => {
  it('写请求和读请求共用限速队列', async () => {
    const s = writeSetup({ dryRun: false, folders: [TEST_A, TEST_B] });
    await s.client.createFolder('[test] x');
    await s.client.moveItems(MID, 11, 12, [{ id: 1, type: 2 }]);
    // POST、GET、GET、POST：后三个各等满 1000ms
    expect(s.calls.map((c) => c.init?.method)).toEqual(['POST', 'GET', 'GET', 'POST']);
    expect(s.sleeps).toEqual([1000, 1000, 1000]);
  });
  it('并发的写请求也串行', async () => {
    const s = writeSetup({ dryRun: false });
    await Promise.all([s.client.createFolder('[test] a'), s.client.createFolder('[test] b')]);
    expect(s.sleeps).toEqual([1000]);
  });
});
