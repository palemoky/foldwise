import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTabFetch, findBiliTab, readCsrfInTab } from '../src/bilibili/transport';

type Injection = { target: { tabId: number }; world: string; func: unknown; args: unknown[] };

/** 手写的假 chrome：executeScript 不真的执行 func，只记录参数并返回预设结果 */
function stubChrome(opts: {
  execute?: (inj: Injection) => unknown;
  tabs?: { id?: number; url?: string; status?: string }[];
}) {
  const injections: Injection[] = [];
  const queries: unknown[] = [];
  vi.stubGlobal('chrome', {
    scripting: {
      executeScript: vi.fn(async (inj: Injection) => {
        injections.push(inj);
        return opts.execute ? opts.execute(inj) : [];
      }),
    },
    tabs: {
      query: vi.fn(async (q: unknown) => {
        queries.push(q);
        return opts.tabs ?? [];
      }),
    },
  });
  return { injections, queries };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createTabFetch', () => {
  it('把请求交给 executeScript，URLSearchParams 先变成字符串', async () => {
    const { injections } = stubChrome({
      execute: () => [{ result: { ok: true, status: 200, text: '{"code":0,"data":{"id":5}}' } }],
    });
    const f = createTabFetch(7);
    const res = await f('https://api.bilibili.com/x/v3/fav/folder/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title: '[test] a', csrf: 'c' }),
      credentials: 'include',
    });
    expect(injections).toHaveLength(1);
    const inj = injections[0];
    expect(inj.target).toEqual({ tabId: 7 });
    expect(inj.world).toBe('ISOLATED');
    expect(typeof inj.func).toBe('function');
    expect(inj.args).toEqual([
      'https://api.bilibili.com/x/v3/fav/folder/add',
      'POST',
      { 'content-type': 'application/x-www-form-urlencoded' },
      'title=%5Btest%5D+a&csrf=c',
    ]);
    // args 必须能被结构化克隆
    expect(() => structuredClone(inj.args)).not.toThrow();
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ code: 0, data: { id: 5 } });
  });

  it('GET 默认方法、没有 body', async () => {
    const { injections } = stubChrome({ execute: () => [{ result: { ok: true, status: 200, text: '{}' } }] });
    await createTabFetch(3)(new URL('https://api.bilibili.com/x/web-interface/nav'));
    expect(injections[0].args).toEqual(['https://api.bilibili.com/x/web-interface/nav', 'GET', {}, null]);
  });

  it('非 2xx 状态原样带回', async () => {
    stubChrome({ execute: () => [{ result: { ok: true, status: 412, text: 'blocked' } }] });
    const res = await createTabFetch(1)('https://api.bilibili.com/x/v3/fav/folder/add', { method: 'POST' });
    expect(res.status).toBe(412);
    expect(res.ok).toBe(false);
    expect(await res.text()).toBe('blocked');
  });

  it('不是 api.bilibili.com 的地址被拒绝，不调 executeScript', async () => {
    const { injections } = stubChrome({ execute: () => [{ result: { ok: true, status: 200, text: '' } }] });
    const f = createTabFetch(1);
    for (const url of [
      'https://www.bilibili.com/x',
      'http://api.bilibili.com/x',
      'https://api.bilibili.com.evil.com/x',
      'https://example.com/https://api.bilibili.com/',
    ]) {
      await expect(f(url)).rejects.toThrow(/只允许/);
    }
    expect(injections).toHaveLength(0);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('executeScript 抛错时抛中文说明', async () => {
    stubChrome({
      execute: () => {
        throw new Error('No tab with id: 1');
      },
    });
    const err = await createTabFetch(1)('https://api.bilibili.com/x').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('无法在 bilibili.com 标签页里执行');
    expect(err.message).toContain('No tab with id: 1');
  });

  it('executeScript 返回空结果时抛中文说明', async () => {
    for (const results of [[], undefined, [{}], [{ result: undefined }]]) {
      stubChrome({ execute: () => results });
      const err = await createTabFetch(1)('https://api.bilibili.com/x').catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('没有返回结果');
    }
  });

  it('标签页里 fetch 自己抛错时把错误信息带回来', async () => {
    stubChrome({ execute: () => [{ result: { ok: false, error: 'Failed to fetch' } }] });
    const err = await createTabFetch(1)('https://api.bilibili.com/x').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('标签页里的请求失败');
    expect(err.message).toContain('Failed to fetch');
  });
});

describe('findBiliTab', () => {
  it('按泛域名查找，返回标签页 id 和它的 host', async () => {
    const { queries } = stubChrome({ tabs: [{ id: 21, url: 'https://space.bilibili.com/1/favlist', status: 'complete' }] });
    expect(await findBiliTab()).toEqual({ tabId: 21, host: 'space.bilibili.com' });
    expect(queries).toEqual([{ url: ['https://*.bilibili.com/*'] }]);
  });
  it('有 www 的优先，其次是加载完的', async () => {
    stubChrome({
      tabs: [
        { id: 1, url: 'https://t.bilibili.com/', status: 'complete' },
        { id: 2, url: 'https://www.bilibili.com/video/BV1', status: 'loading' },
        { id: 3, url: 'https://www.bilibili.com/', status: 'complete' },
      ],
    });
    expect((await findBiliTab())?.tabId).toBe(3);
    stubChrome({
      tabs: [
        { id: 1, url: 'https://t.bilibili.com/', status: 'loading' },
        { id: 2, url: 'https://live.bilibili.com/', status: 'complete' },
      ],
    });
    expect((await findBiliTab())?.tabId).toBe(2);
  });
  it('没有标签页、或标签页没有 id 时返回 undefined', async () => {
    stubChrome({ tabs: [] });
    expect(await findBiliTab()).toBeUndefined();
    stubChrome({ tabs: [{ url: 'https://www.bilibili.com/' }] });
    expect(await findBiliTab()).toBeUndefined();
  });
});

describe('readCsrfInTab', () => {
  it('在指定标签页里读 bili_jct', async () => {
    const { injections } = stubChrome({ execute: () => [{ result: 'abc' }] });
    expect(await readCsrfInTab(9)).toBe('abc');
    expect(injections[0].target).toEqual({ tabId: 9 });
    expect(injections[0].world).toBe('ISOLATED');
    expect(injections[0].args).toEqual(['bili_jct']);
  });
  it('没有这个 cookie 时返回 undefined', async () => {
    stubChrome({ execute: () => [{ result: null }] });
    expect(await readCsrfInTab(9)).toBeUndefined();
  });
  it('注入失败时抛中文说明', async () => {
    stubChrome({
      execute: () => {
        throw new Error('Cannot access contents of the page');
      },
    });
    await expect(readCsrfInTab(9)).rejects.toThrow(/无法在 bilibili.com 标签页里执行/);
  });
});
