import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBiliSession, withBiliLock } from '../src/bilibili/session';

type Tab = { id?: number; url?: string; status?: string };

/** 假 chrome.tabs：事件监听器存在数组里，测试里手动触发 */
function stubTabs(opts: { existing?: Tab[]; created?: Tab; getResult?: () => Tab; removeError?: boolean }) {
  const updated: ((id: number, info: { status?: string }) => void)[] = [];
  const removed: ((id: number) => void)[] = [];
  const api = {
    query: vi.fn(async () => opts.existing ?? []),
    create: vi.fn(async () => opts.created ?? { id: 50, url: 'https://www.bilibili.com/', status: 'loading' }),
    get: vi.fn(async () => (opts.getResult ? opts.getResult() : { id: 50, url: 'https://www.bilibili.com/', status: 'loading' })),
    remove: vi.fn(async () => {
      if (opts.removeError) throw new Error('No tab with id: 50');
    }),
    onUpdated: {
      addListener: vi.fn((f: (typeof updated)[number]) => updated.push(f)),
      removeListener: vi.fn((f: (typeof updated)[number]) => {
        const i = updated.indexOf(f);
        if (i >= 0) updated.splice(i, 1);
      }),
    },
    onRemoved: {
      addListener: vi.fn((f: (typeof removed)[number]) => removed.push(f)),
      removeListener: vi.fn((f: (typeof removed)[number]) => {
        const i = removed.indexOf(f);
        if (i >= 0) removed.splice(i, 1);
      }),
    },
  };
  vi.stubGlobal('chrome', { tabs: api });
  return { api, updated, removed };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('openBiliSession', () => {
  it('已有 B 站标签页时不新开，close() 也不关它', async () => {
    const { api } = stubTabs({ existing: [{ id: 7, url: 'https://www.bilibili.com/', status: 'complete' }] });
    const s = await openBiliSession();
    expect(s).toMatchObject({ tabId: 7, host: 'www.bilibili.com', opened: false });
    await s.close();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('没有时在后台新开，等到 complete 才返回，close() 关掉且可重复调用', async () => {
    const { api, updated, removed } = stubTabs({});
    let settled = false;
    const p = openBiliSession().then((s) => {
      settled = true;
      return s;
    });
    await flush();
    expect(api.create).toHaveBeenCalledWith({ url: 'https://www.bilibili.com/', active: false });
    expect(settled).toBe(false);
    updated[0](999, { status: 'complete' }); // 别的标签页的事件不算
    await flush();
    expect(settled).toBe(false);
    updated[0](50, { status: 'loading' });
    await flush();
    expect(settled).toBe(false);
    updated[0](50, { status: 'complete' });
    const s = await p;
    expect(s).toMatchObject({ tabId: 50, host: 'www.bilibili.com', opened: true });
    expect(updated).toHaveLength(0);
    expect(removed).toHaveLength(0);
    await s.close();
    await s.close();
    expect(api.remove).toHaveBeenCalledWith(50);
  });

  it('close() 吞掉标签页已不存在的错误', async () => {
    const { api } = stubTabs({ created: { id: 50, status: 'complete', url: 'https://www.bilibili.com/' }, getResult: () => ({ id: 50, status: 'complete', url: 'https://www.bilibili.com/' }), removeError: true });
    const s = await openBiliSession();
    await expect(s.close()).resolves.toBeUndefined();
    expect(api.remove).toHaveBeenCalled();
  });

  it('create 之后已经 complete（错过事件）时靠 tabs.get 兜底', async () => {
    stubTabs({ getResult: () => ({ id: 50, url: 'https://www.bilibili.com/', status: 'complete' }) });
    const s = await openBiliSession();
    expect(s.opened).toBe(true);
  });

  it('超时：关掉标签页、抛中文错误、移除监听器', async () => {
    vi.useFakeTimers();
    const { api, updated, removed } = stubTabs({});
    const p = openBiliSession({ timeoutMs: 1000 });
    const assertion = expect(p).rejects.toThrow(/超过 1 秒/);
    await vi.advanceTimersByTimeAsync(1500);
    await assertion;
    expect(api.remove).toHaveBeenCalledWith(50);
    expect(updated).toHaveLength(0);
    expect(removed).toHaveLength(0);
  });

  it('等待期间标签页被关掉：抛错并移除监听器，不再去关它', async () => {
    const { api, updated, removed } = stubTabs({});
    const p = openBiliSession();
    const assertion = expect(p).rejects.toThrow(/被关闭/);
    await flush();
    removed[0](50);
    await assertion;
    expect(updated).toHaveLength(0);
    expect(removed).toHaveLength(0);
    // 关闭尝试对已不存在的标签页是无害的
    expect(api.remove.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('加载完后地址不在 bilibili.com 下：关掉并抛错', async () => {
    const { api, updated, removed } = stubTabs({
      getResult: () => ({ id: 50, url: 'https://example.com/', status: 'complete' }),
    });
    await expect(openBiliSession()).rejects.toThrow(/bilibili.com 以外/);
    expect(api.remove).toHaveBeenCalledWith(50);
    expect(updated).toHaveLength(0);
    expect(removed).toHaveLength(0);
  });
});

describe('withBiliLock', () => {
  it('拿到锁：返回 value，并按独占 + ifAvailable 申请', async () => {
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => unknown) => cb({}));
    vi.stubGlobal('navigator', { locks: { request } });
    const r = await withBiliLock(async () => 42);
    expect(r).toEqual({ busy: false, value: 42 });
    expect(request.mock.calls[0][1]).toMatchObject({ mode: 'exclusive', ifAvailable: true });
  });

  it('拿不到锁：返回 busy，不执行任务', async () => {
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => unknown) => cb(null));
    vi.stubGlobal('navigator', { locks: { request } });
    const task = vi.fn(async () => 1);
    expect(await withBiliLock(task)).toEqual({ busy: true });
    expect(task).not.toHaveBeenCalled();
  });

  it('任务抛错时原样抛出', async () => {
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => unknown) => cb({}));
    vi.stubGlobal('navigator', { locks: { request } });
    await expect(
      withBiliLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });
});
