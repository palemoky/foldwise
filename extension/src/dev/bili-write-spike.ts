// Bilibili 写操作摸底：验证写请求能否发出，以及移走再移回后收藏夹内顺序是否改变。
// 从插件页面直接发的写请求返回过 412，所以默认改为在用户已打开的 bilibili.com 标签页里发（不改写任何请求头）。
// 报告里不放 mid、用户名、csrf、cookie，也不列非 [test] 收藏夹的标题；mid 只在内存里用来调接口。
import { BiliError, createBiliClient, isTestFolder, type BiliFolder, type BiliItem } from '../bilibili/api';
import { createTabFetch, findBiliTab, readCsrfInTab } from '../bilibili/transport';

const TEMP_TITLE = '[test] 摸底临时';
const TEMP_ID_PLACEHOLDER = '<新建后得到的 id>';
const BILI_ORIGINS = ['https://api.bilibili.com/*', 'https://www.bilibili.com/*'];

type Transport = 'tab' | 'direct';
const TRANSPORT_LABEL: Record<Transport, string> = {
  tab: '在 bilibili.com 标签页里发',
  direct: '从插件页面直接发',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($('biliw-status').textContent = text);

function describeError(e: unknown): string {
  if (e instanceof BiliError) return `${e.message}（code=${e.code ?? '无'}，status=${e.status ?? '无'}）`;
  return e instanceof Error ? e.message : String(e);
}

function formatParams(params: Record<string, string>): string {
  const shown = { ...params };
  if ('mid' in shown) shown.mid = '<mid>';
  return Object.entries(shown)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(' ');
}

/** 第几条（从 1 数）；不在这一页时写明 */
function positionOf(ids: number[], id: number): string {
  const i = ids.indexOf(id);
  return i < 0 ? '不在第 1 页' : `第 ${i + 1} 条`;
}

async function getCsrfByCookies(): Promise<string | undefined> {
  const c = await chrome.cookies.get({ url: 'https://www.bilibili.com', name: 'bili_jct' });
  return c?.value || undefined;
}

interface Ctx {
  lines: string[];
  flush: () => void;
  client: ReturnType<typeof createBiliClient>;
  mid: number;
  srcId?: number;
  moved?: BiliItem;
  createAttempted: boolean;
  tempId?: number;
}

/** 每个写请求单独记一行结果，失败时原样抛出交给外层停止 */
async function write<T>(ctx: Ctx, label: string, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    ctx.lines.push(`  结果（${label}）：成功`);
    return r;
  } catch (e) {
    ctx.lines.push(`  结果（${label}）：失败：${describeError(e)}`);
    throw e;
  } finally {
    ctx.flush();
  }
}

async function main(ctx: Ctx, dryRun: boolean): Promise<void> {
  const { lines, flush, client, mid } = ctx;

  const folders = await client.listFolders(mid);
  if (folders.some((f) => f.title === TEMP_TITLE)) {
    lines.push(`已经存在名为「${TEMP_TITLE}」的收藏夹（上次没清干净），已停止。请手动删掉它再运行。`);
    return;
  }
  const src = folders.find((f) => isTestFolder(f.title) && f.title !== TEMP_TITLE && f.mediaCount > 0);
  if (!src) {
    lines.push('没有找到非空的 [test] 收藏夹，已停止。');
    return;
  }
  ctx.srcId = src.id;
  lines.push(`源收藏夹：「${src.title}」（${src.mediaCount} 条）`);

  const before = (await client.listItems(src.id, 1)).items;
  if (before.length === 0) {
    lines.push('源收藏夹第 1 页是空的，已停止。');
    return;
  }
  const beforeIds = before.map((it) => it.id);
  const moved = before[before.length - 1];
  ctx.moved = moved;
  lines.push(
    `第 1 页共 ${before.length} 条；被移动的视频：「${moved.title}」（type=${moved.type}，${positionOf(beforeIds, moved.id)}）`,
  );
  flush();

  lines.push('', `第 5 步：新建「${TEMP_TITLE}」`);
  ctx.createAttempted = true;
  const created = await write(ctx, '新建', () => client.createFolder(TEMP_TITLE));

  if (dryRun) {
    const move = (from: string, to: string): Record<string, string> => ({
      src_media_id: from,
      tar_media_id: to,
      mid: '<mid>',
      resources: `${moved.id}:${moved.type}`,
      platform: 'web',
      csrf: '<csrf>',
    });
    const pending: [string, Record<string, string>][] = [
      ['/x/v3/fav/resource/move', move(String(src.id), TEMP_ID_PLACEHOLDER)],
      ['/x/v3/fav/resource/move', move(TEMP_ID_PLACEHOLDER, String(src.id))],
      ['/x/v3/fav/folder/del', { media_ids: TEMP_ID_PLACEHOLDER, csrf: '<csrf>' }],
    ];
    // dry-run 没有真实的临时收藏夹，调 moveItems/deleteFolder 只会被保护拦下，所以直接写出本来会发的请求
    lines.push('', 'dry-run：后续本来会依次发出：');
    for (const [path, params] of pending) {
      lines.push(`写请求（dry-run，未发出）：POST ${path}`, `  参数：${formatParams(params)}`);
    }
    lines.push('', 'dry-run：没有发出任何写请求。');
    return;
  }

  let tempId = created.id;
  if (tempId === undefined) {
    lines.push('  响应里没有 id，重新拉列表按标题找');
    const found = (await client.listFolders(mid)).filter((f) => f.title === TEMP_TITLE);
    if (found.length !== 1) throw new Error(`按标题找到 ${found.length} 个「${TEMP_TITLE}」，无法确定临时收藏夹`);
    tempId = found[0].id;
    lines.push('  注意：这个 id 不是从新建响应里拿到的，客户端的保护会拒绝删除它，最后需要手动删');
  }
  ctx.tempId = tempId;
  flush();

  lines.push('', '第 6 步：源 → 临时');
  await write(ctx, '移走', () => client.moveItems(mid, src.id, tempId, [moved]));
  const srcAfterOut = (await client.listItems(src.id, 1)).items.map((it) => it.id);
  const tempAfterOut = (await client.listItems(tempId, 1)).items.map((it) => it.id);
  lines.push(`  从源收藏夹第 1 页消失：${srcAfterOut.includes(moved.id) ? '否' : '是'}`);
  lines.push(`  出现在临时收藏夹：${tempAfterOut.includes(moved.id) ? '是' : '否'}`);
  flush();

  lines.push('', '第 7 步：临时 → 源');
  await write(ctx, '移回', () => client.moveItems(mid, tempId, src.id, [moved]));
  const afterIds = (await client.listItems(src.id, 1)).items.map((it) => it.id);
  const back = afterIds.includes(moved.id);
  const same = afterIds.length === beforeIds.length && afterIds.every((id, i) => id === beforeIds[i]);
  lines.push(`  回到源收藏夹第 1 页：${back ? '是' : '否'}`);
  lines.push(`  第 1 页的 id 顺序与移动前完全一致：${same ? '是' : '否'}`);
  if (!same) {
    lines.push(`  该视频位置：移动前 ${positionOf(beforeIds, moved.id)}，移动后 ${positionOf(afterIds, moved.id)}`);
    lines.push(`  移动前顺序：${beforeIds.join(',')}`);
    lines.push(`  移动后顺序：${afterIds.join(',')}`);
  }
  flush();

  lines.push('', '第 8 步：删除临时收藏夹');
  await write(ctx, '删除', () => client.deleteFolder(mid, tempId));
  ctx.tempId = undefined;
  ctx.createAttempted = false;
  const stillThere = (await client.listFolders(mid)).some((f) => f.id === tempId);
  lines.push(`  临时收藏夹已不在列表里：${stillThere ? '否（仍然存在）' : '是'}`);
}

/** 中途失败后尽力把账号恢复原样；每一步都写进报告，做不到的列给用户手动处理 */
async function cleanup(ctx: Ctx): Promise<void> {
  const { lines, client, mid } = ctx;
  const manual: string[] = [];
  lines.push('', '收尾：');

  let temp: BiliFolder | undefined;
  if (ctx.createAttempted) {
    try {
      const folders = await client.listFolders(mid);
      temp =
        ctx.tempId !== undefined
          ? folders.find((f) => f.id === ctx.tempId)
          : folders.find((f) => f.title === TEMP_TITLE);
      lines.push(`- 临时收藏夹${temp ? `存在（${temp.mediaCount} 条）` : '不存在'}`);
    } catch (e) {
      lines.push(`- 查询临时收藏夹失败：${describeError(e)}`);
      manual.push(`检查是否残留「${TEMP_TITLE}」收藏夹，有的话把里面的视频移回 [test] 收藏夹后删掉它`);
    }
  } else {
    lines.push('- 没有新建过临时收藏夹，无需收尾');
  }

  if (temp && ctx.moved && ctx.srcId !== undefined) {
    try {
      const inTemp = (await client.listItems(temp.id, 1)).items.some((it) => it.id === ctx.moved!.id);
      if (inTemp) {
        lines.push(`- 视频「${ctx.moved.title}」还在临时收藏夹里，尝试移回`);
        try {
          await client.moveItems(mid, temp.id, ctx.srcId, [ctx.moved]);
          lines.push('  移回成功');
          temp = (await client.listFolders(mid)).find((f) => f.id === temp!.id);
        } catch (e) {
          lines.push(`  移回失败：${describeError(e)}`);
          manual.push(`把视频「${ctx.moved.title}」从「${TEMP_TITLE}」移回源 [test] 收藏夹`);
        }
      } else {
        lines.push('- 视频不在临时收藏夹里');
      }
    } catch (e) {
      lines.push(`- 查询临时收藏夹内容失败：${describeError(e)}`);
      manual.push(`检查「${TEMP_TITLE}」里是否还有视频，有的话移回源 [test] 收藏夹`);
    }
  }

  if (temp) {
    if (temp.mediaCount === 0) {
      lines.push('- 临时收藏夹为空，尝试删除');
      try {
        await client.deleteFolder(mid, temp.id);
        lines.push('  删除成功');
      } catch (e) {
        lines.push(`  删除失败：${describeError(e)}`);
        manual.push(`删除「${TEMP_TITLE}」收藏夹`);
      }
    } else {
      lines.push(`- 临时收藏夹里还有 ${temp.mediaCount} 条，不删除`);
      manual.push(`把「${TEMP_TITLE}」里的内容移回源 [test] 收藏夹，然后删掉它`);
    }
  }

  lines.push('', manual.length ? '需要手动处理：' : '无需手动处理。');
  for (const m of manual) lines.push(`- ${m}`);
}

async function collect(lines: string[], flush: () => void, dryRun: boolean, transport: Transport): Promise<void> {
  let getCsrf = getCsrfByCookies;
  let fetchImpl: typeof fetch | undefined;
  if (transport === 'tab') {
    const tabId = await findBiliTab();
    if (tabId === undefined) {
      lines.push('没有打开的 www.bilibili.com 标签页，请先打开一个（保持登录）再运行');
      return;
    }
    // 读和写（包括收尾）都走这个标签页，避免同一次摸底里混用两种发送方式
    fetchImpl = createTabFetch(tabId);
    getCsrf = () => readCsrfInTab(tabId);
  }

  // 单独探一次 cookie：dry-run 时客户端不会调 getCsrf，但提前知道能不能取到对真跑有用
  try {
    lines.push(`csrf：${(await getCsrf()) ? '取到' : '没取到'}`);
  } catch (e) {
    lines.push(`csrf：没取到（${e instanceof Error ? e.message : String(e)}）`);
  }

  const client = createBiliClient({
    dryRun,
    fetch: fetchImpl,
    getCsrf,
    onWrite: (info) => {
      lines.push(`写请求${info.dryRun ? '（dry-run，未发出）' : ''}：POST ${info.path}`);
      lines.push(`  参数：${formatParams(info.params)}`);
      flush();
    },
  });

  const nav = await client.nav();
  if (!nav.isLogin || nav.mid === undefined) {
    lines.push('未登录 Bilibili（或没有拿到登录信息），已停止。');
    return;
  }
  lines.push('登录状态：已登录', '');
  flush();

  const ctx: Ctx = { lines, flush, client, mid: nav.mid, createAttempted: false };
  try {
    await main(ctx, dryRun);
  } catch (e) {
    lines.push('', `出错，已停止后续步骤：${describeError(e)}`);
    flush();
    if (!dryRun) await cleanup(ctx);
  }
}

$('biliw-run').addEventListener('click', () => {
  const btn = $<HTMLButtonElement>('biliw-run');
  const dryRun = !$<HTMLInputElement>('biliw-real').checked;
  const transport: Transport = $<HTMLSelectElement>('biliw-transport').value === 'direct' ? 'direct' : 'tab';
  // 必须在用户手势内同步发起，前面不能有 await
  const granted = chrome.permissions.request({
    permissions: [transport === 'tab' ? 'scripting' : 'cookies'],
    origins: BILI_ORIGINS,
  });
  btn.disabled = true;
  const lines = [
    'Bilibili 写操作摸底',
    `发送方式：${TRANSPORT_LABEL[transport]}`,
    `日期：${new Date().toISOString()}`,
    `UA：${navigator.userAgent}`,
    `模式：${dryRun ? 'dry-run（不发任何写请求）' : '真实执行写操作'}`,
    '',
  ];
  const flush = () => ($<HTMLTextAreaElement>('biliw-out').value = lines.join('\n'));
  flush();
  status('请求权限…');
  void (async () => {
    try {
      if (!(await granted)) {
        lines.push(`用户拒绝了 ${transport === 'tab' ? 'scripting' : 'cookies'} 或 bilibili.com 的访问权限，已停止。`);
        return;
      }
      status('运行中…');
      await collect(lines, flush, dryRun, transport);
    } catch (e) {
      lines.push(`出错：${describeError(e)}`);
    } finally {
      flush();
      status('完成。点「复制结果」，把内容贴给 Claude。');
      btn.disabled = false;
    }
  })();
});

$('biliw-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($<HTMLTextAreaElement>('biliw-out').value);
  status('已复制');
});
