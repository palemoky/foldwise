// 让 Bilibili 请求在用户已打开的 bilibili.com 标签页里发出（M3 摸底）。
// 从插件页面直接发的写请求会被 412 拦下；在 B 站自己的页面环境里发，请求的来源和登录态都是用户平时浏览时的样子，
// 我们不改写任何请求头。读 csrf 也在标签页里从 document.cookie 取，所以这条路不需要 cookies 权限。

const API_PREFIX = 'https://api.bilibili.com/';

type TabFetchResult = { ok: true; status: number; text: string } | { ok: false; error: string };

/** 在标签页的 ISOLATED world 里执行；必须自包含，executeScript 只序列化函数源码，不带闭包 */
async function fetchInPage(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | null,
): Promise<TabFetchResult> {
  try {
    const res = await fetch(url, { method, headers, body, credentials: 'include' });
    return { ok: true, status: res.status, text: await res.text() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 同样必须自包含 */
function readCookieInPage(name: string): string | null {
  for (const part of document.cookie.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** body 只接受字符串和 URLSearchParams：args 要能结构化克隆，客户端也只会传这两种 */
function serializeBody(body: BodyInit | null | undefined): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new Error('在标签页里发请求只支持字符串或 URLSearchParams 的请求体');
}

/** executeScript 失败多半是标签页关了、跳到了别的站或者没授权，统一翻成能看懂的说明 */
async function runInTab<Args extends unknown[], R>(
  tabId: number,
  func: (...args: Args) => R,
  args: Args,
): Promise<Awaited<R>> {
  let results: { result?: unknown }[] | undefined;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func, args });
  } catch (e) {
    throw new Error(
      `无法在 bilibili.com 标签页里执行（标签页可能已关闭、已离开 bilibili.com，或没有授予权限）：${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  const result = results?.[0]?.result;
  if (result === undefined) {
    throw new Error('在 bilibili.com 标签页里执行没有返回结果（标签页可能正在加载或已关闭），请刷新该标签页后重试');
  }
  return result as Awaited<R>;
}

export function createTabFetch(tabId: number): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    if (!url.startsWith(API_PREFIX)) {
      throw new Error(`只允许在标签页里请求 ${API_PREFIX} 下的地址`);
    }
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const body = serializeBody(init?.body);
    const r = await runInTab(tabId, fetchInPage, [url, method, headers, body]);
    if (!r.ok) throw new Error(`标签页里的请求失败：${r.error}`);
    // 这几个状态码不允许带 body，直接传会让 Response 构造函数抛错
    const nullBody = [101, 204, 205, 304].includes(r.status);
    return new Response(nullBody ? null : r.text, { status: r.status });
  };
}

/** 申请权限和查找标签页用同一个范围：bilibili.com 的任何子域名（www、space、t、live…），api 也在内 */
export const BILI_ORIGINS = ['https://*.bilibili.com/*'];

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host;
  } catch {
    return '';
  }
}

/**
 * 找一个开着的 B 站页面。任何子域名都行；有 www 的优先（实测过的就是它），其次是已经加载完的。
 * 返回 host 只为了让调用方在报告里写明用的是哪个页面
 */
export async function findBiliTab(): Promise<{ tabId: number; host: string } | undefined> {
  const tabs = await chrome.tabs.query({ url: BILI_ORIGINS });
  const score = (t: chrome.tabs.Tab) =>
    (hostOf(t.url) === 'www.bilibili.com' ? 2 : 0) + (t.status === 'complete' || t.status === undefined ? 1 : 0);
  const best = tabs
    .filter((t) => t.id !== undefined)
    .sort((x, y) => score(y) - score(x))[0];
  return best ? { tabId: best.id!, host: hostOf(best.url) } : undefined;
}

/** 返回值是登录凭证的一部分：调用方不得把它写进日志或错误信息 */
export async function readCsrfInTab(tabId: number): Promise<string | undefined> {
  const value = await runInTab(tabId, readCookieInPage, ['bili_jct']);
  return value || undefined;
}
