// B 站整理的「会话」：保证有一个能执行脚本的 bilibili.com 标签页，并保证同一时间只有一个页面在写。
// 不读、不记录任何 cookie、mid、用户名。
import { BILI_ORIGINS, findBiliTab } from './transport';

/** B 站整理的撤销快照在 chrome.storage.local 里的键（和 dev/bili-organize-panel.ts 里现在用的 'biliUndo' 是同一个） */
export const BILI_UNDO_KEY = 'biliUndo';

const BILI_HOME = 'https://www.bilibili.com/';
const LOCK_NAME = 'smart-bookmarks-bili-write';
const DEFAULT_TIMEOUT_MS = 30_000;

/** 申请 scripting 权限和 bilibili.com 的访问权限。必须在用户手势里同步调用（前面不能有 await） */
export function requestBiliAccess(): Promise<boolean> {
  return chrome.permissions.request({ permissions: ['scripting'], origins: BILI_ORIGINS });
}

export interface BiliSession {
  tabId: number;
  host: string;
  /** true：这个标签页是我们为这次操作在后台开的 */
  opened: boolean;
  /** 只关我们自己开的标签页；用户原有的标签页不动。可重复调用，标签页已经不在时不抛错 */
  close(): Promise<void>;
}

function isBiliHost(host: string): boolean {
  return host === 'bilibili.com' || host.endsWith('.bilibili.com');
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host;
  } catch {
    return '';
  }
}

async function removeQuietly(tabId: number): Promise<void> {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // 标签页已经不在了（用户先关了它）：目的已达到
  }
}

/**
 * 先用 findBiliTab() 找已打开的 B 站页面；没有就在后台开一个（chrome.tabs.create，active: false，
 * 地址 https://www.bilibili.com/ ——这是实测过能发通写请求的域名），等它加载到可以执行脚本再返回。
 */
export async function openBiliSession(deps: { timeoutMs?: number } = {}): Promise<BiliSession> {
  const existing = await findBiliTab();
  if (existing) {
    return { tabId: existing.tabId, host: existing.host, opened: false, close: async () => {} };
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let tabId: number | undefined;
  let onUpdated: ((id: number, info: chrome.tabs.TabChangeInfo) => void) | undefined;
  let onRemoved: ((id: number) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (onUpdated) chrome.tabs.onUpdated.removeListener(onUpdated);
    if (onRemoved) chrome.tabs.onRemoved.removeListener(onRemoved);
    if (timer !== undefined) clearTimeout(timer);
  };

  try {
    // 先注册监听、再 create：tab id 要等 create 返回才知道，所以监听里用闭包变量比较，
    // create 之后再 get 一次兜底，避免 complete 事件在拿到 id 之前就已经发出
    let finish!: () => void;
    let fail!: (e: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    done.catch(() => {}); // 提前失败但还没人 await 时避免未处理的 rejection

    onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    onRemoved = (id) => {
      if (id === tabId) fail(new Error('后台打开的 B 站页面在加载期间被关闭了，请重试'));
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(
      () => fail(new Error(`打开 B 站页面超过 ${Math.round(timeoutMs / 1000)} 秒还没加载完，请检查网络后重试`)),
      timeoutMs,
    );

    const created = await chrome.tabs.create({ url: BILI_HOME, active: false });
    if (created.id === undefined) throw new Error('无法在后台打开 B 站页面');
    tabId = created.id;

    // 事件可能已经错过了：主动查一次当前状态
    try {
      const now = await chrome.tabs.get(tabId);
      if (now.status === 'complete') finish();
    } catch {
      fail(new Error('后台打开的 B 站页面在加载期间被关闭了，请重试'));
    }

    await done;

    const tab = await chrome.tabs.get(tabId);
    const host = hostOf(tab.url);
    if (!isBiliHost(host)) {
      throw new Error('后台打开的页面被重定向到了 bilibili.com 以外的地址，已关闭；请检查网络或代理设置后重试');
    }
    cleanup();
    const id = tabId;
    return { tabId: id, host, opened: true, close: () => removeQuietly(id) };
  } catch (e) {
    cleanup();
    if (tabId !== undefined) await removeQuietly(tabId);
    throw e;
  }
}

/**
 * 同一时间只允许一个页面做 B 站的写操作（应用 / 撤销）：用 navigator.locks 的独占锁（ifAvailable），
 * 拿不到锁时不排队，直接返回 { busy: true }。
 */
export async function withBiliLock<T>(task: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  return navigator.locks.request(LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) return { busy: true as const };
    return { busy: false as const, value: await task() };
  });
}
