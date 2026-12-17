/**
 * 跨页面的独占锁：同一个名字同一时间只有一个页面（或 service worker）能执行 task。
 * 拿不到锁时不排队，直接返回 { busy: true }，由调用方告诉用户。
 */
export async function tryLock<T>(name: string, task: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> {
  return navigator.locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) return { busy: true as const };
    return { busy: false as const, value: await task() };
  });
}
