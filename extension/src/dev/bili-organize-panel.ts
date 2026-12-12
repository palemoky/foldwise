// Bilibili 整理（调试页，只限 [test] 收藏夹）：读 [test] 收藏夹 → 免费引擎生成方案 → 预览 → 应用 / 撤销。
// 所有 B 站请求在用户打开的 bilibili.com 标签页里发（插件页面直接发的写请求会被 412 拦下）。
// 报告里不放 mid、用户名、csrf、cookie；mid 只在内存里用来调接口。
// 应用和撤销复用 bilibili/flow.ts（和正式整理页同一套写锁、快照检查和撤销范围），策略固定用 devPolicy。
import { createEngines } from '../ai/engines';
import { fallbacksOf, organizeWith } from '../ai/resolve';
import { getSettings } from '../ai/settings';
import { ENGINE_LABELS } from '../ai/types';
import { BiliError, createBiliClient } from '../bilibili/api';
import {
  applyPreparedPlan,
  chromeUndoStore,
  devPolicy,
  BILI_ENGINE_PREFERENCE,
  freeEngineOrder,
  undoLastBiliPlan,
  withoutCloud,
  type BiliConnection,
  type BiliFlowDeps,
  type PreparedBiliPlan,
} from '../bilibili/flow';
import { loadLibrary, toBiliPlan, toOrganizeInput } from '../bilibili/organize';
import { requestBiliAccess, withBiliLock } from '../bilibili/session';
import { createTabFetch, findBiliTab, readCsrfInTab } from '../bilibili/transport';

const ORDER_NOTE = '撤销会把视频移回原收藏夹，但会排到最前，不恢复原来的顺序';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($('bilio-status').textContent = text);
const BUTTONS = ['bilio-plan', 'bilio-apply', 'bilio-undo'];

const engines = createEngines();

/** 生成后、应用前的方案。一个方案只能应用一次，点「应用」时立刻清空 */
let current: PreparedBiliPlan | null = null;

function describeError(e: unknown): string {
  if (e instanceof BiliError) return `${e.message}（code=${e.code ?? '无'}，status=${e.status ?? '无'}）`;
  return e instanceof Error ? e.message : String(e);
}

type Client = ReturnType<typeof createBiliClient>;

/** 调试页不替用户开标签页：要求已经开着一个 B 站页面，用完也不关它 */
function tabDeps(lines: string[]): BiliFlowDeps {
  const connect = async (): Promise<BiliConnection> => {
    const tab = await findBiliTab();
    if (!tab) throw new Error('没有打开的 B 站页面（bilibili.com 的任何页面都行），请先打开一个（保持登录）再运行，已停止。');
    lines.push(`请求从这个页面发出：${tab.host}`);
    const { tabId } = tab;
    return {
      client: (options) =>
        createBiliClient({ ...options, fetch: createTabFetch(tabId), getCsrf: () => readCsrfInTab(tabId) }),
      close: async () => {},
    };
  };
  return { connect, store: chromeUndoStore, lock: withBiliLock };
}

/** 找到 bilibili.com 标签页并建客户端；没有标签页或未登录时写明原因返回 undefined */
async function connect(
  lines: string[],
  options: { dryRun: boolean; ownedFolderIds?: number[] },
): Promise<{ client: Client; mid: number } | undefined> {
  const tab = await findBiliTab();
  if (!tab) {
    lines.push('没有打开的 B 站页面（bilibili.com 的任何页面都行），请先打开一个（保持登录）再运行，已停止。');
    return undefined;
  }
  const { tabId } = tab;
  lines.push(`请求从这个页面发出：${tab.host}`);
  const client = createBiliClient({
    dryRun: options.dryRun,
    ownedFolderIds: options.ownedFolderIds,
    fetch: createTabFetch(tabId),
    getCsrf: () => readCsrfInTab(tabId),
  });
  const nav = await client.nav();
  if (!nav.isLogin || nav.mid === undefined) {
    lines.push('未登录 Bilibili（或没有拿到登录信息），已停止。');
    return undefined;
  }
  return { client, mid: nav.mid };
}

async function generate(lines: string[], flush: () => void): Promise<void> {
  // 红线 6：调试页只用免费引擎。积分档换成不可用的引擎，免费的顺序作为确认范围传入
  const free = await freeEngineOrder(engines);
  if (free.length === 0) {
    lines.push('没有可用的免费引擎（本地模型或自己的 Key），已停止');
    return;
  }
  lines.push(`可用引擎：${free.map((id) => ENGINE_LABELS[id]).join(' → ')}`);

  const conn = await connect(lines, { dryRun: true });
  if (!conn) return;
  lines.push('登录状态：已登录');
  flush();

  const lib = await loadLibrary(conn.client, conn.mid, devPolicy.listable);
  lines.push(`读到 ${lib.folders.length} 个 [test] 收藏夹、${lib.videos.length} 个视频`);
  flush();
  if (lib.videos.length === 0) {
    lines.push('没有可整理的视频，已停止。');
    return;
  }

  status('模型生成中…');
  const input = toOrganizeInput(lib, devPolicy.displayTitle);
  let result: Awaited<ReturnType<typeof organizeWith>>;
  try {
    result = await organizeWith(withoutCloud(engines), input, { onProgress: (d, t) => status(`模型生成中…（${d}/${t} 批）`) }, free, BILI_ENGINE_PREFERENCE);
  } catch (e) {
    for (const f of fallbacksOf(e)) lines.push(`${ENGINE_LABELS[f.engineId]}失败：${f.error}`);
    throw e;
  }
  for (const f of result.fallbacks) lines.push(`${ENGINE_LABELS[f.engineId]}失败（${f.error}），已改用下一档`);
  lines.push(`使用的引擎：${ENGINE_LABELS[result.engineId]}`);
  if (result.engineId === 'byok') lines.push(`模型：${(await getSettings()).byok?.model ?? '未知'}`);
  // 转换之前模型给的原样，用来区分「模型就给了这么多」和「转换时丢了」
  const raw = result.value;
  lines.push(
    `模型给的方案：新建 ${raw.createFolders.length} 个（${raw.createFolders.map((f) => f.title).join('、') || '无'}），移动 ${raw.moves.length} 条`,
    '',
  );

  const { plan, dropped } = toBiliPlan(result.value, lib, devPolicy.newFolderTitle);
  const folderTitle = new Map(lib.folders.map((f) => [f.id, f.title]));
  const createTitle = new Map(plan.createFolders.map((c) => [c.tempId, c.title]));
  const targetTitle = (t: number | string) =>
    (typeof t === 'number' ? folderTitle.get(t) : createTitle.get(t)) ?? String(t);

  lines.push(`要新建的收藏夹（${plan.createFolders.length} 个）：`);
  for (const c of plan.createFolders) lines.push(`- ${c.title}`);
  lines.push('', `移动（${plan.moves.length} 条）：`);
  for (const m of plan.moves) {
    lines.push(`- ${m.video.title}：${folderTitle.get(m.video.folderId) ?? m.video.folderId} → ${targetTitle(m.toFolderId)}`);
  }
  lines.push('', `丢弃（${dropped.length} 条）：`);
  for (const d of dropped) lines.push(`- ${d}`);
  lines.push('', ORDER_NOTE);

  if (plan.moves.length === 0) {
    lines.push('', '方案里没有要移动的视频，不需要应用。');
    return;
  }
  current = {
    plan,
    jobId: `bili-${crypto.randomUUID()}`,
    mid: conn.mid,
    selectedIds: lib.folders.map((f) => f.id),
  };
  lines.push('', '要执行请勾选「真的应用」后点「应用」。');
}

async function apply(lines: string[], flush: () => void, picked: PreparedBiliPlan): Promise<void> {
  lines.push('开始写入…');
  flush();
  const r = await applyPreparedPlan(tabDeps(lines), devPolicy, picked);
  switch (r.kind) {
    case 'busy':
      lines.push('另一个页面正在整理 B 站收藏夹，没有执行任何写操作。');
      return;
    case 'pending-undo':
      // 覆盖它会丢掉上次新建的收藏夹的记录，之后就没法再自动删了
      lines.push('上一次的撤销记录还在（还没撤销，或撤销时有没处理完的项）。请先点「撤销上一次」，再重新生成方案。');
      lines.push('没有执行任何写操作。');
      return;
    case 'account-changed':
      lines.push('登录的账号和生成方案时不同，没有执行任何写操作。请重新生成方案。');
      return;
    case 'done':
      lines.push(`完成：新建 ${r.created} 个收藏夹，移动 ${r.moved} 个视频。`);
      if (r.skipped.length) {
        lines.push('', `跳过（${r.skipped.length} 条）：`);
        for (const s of r.skipped) lines.push(`- ${s}`);
      }
      lines.push('', `需要还原时点「撤销上一次」。${ORDER_NOTE}`);
      return;
    case 'failed':
      lines.push(`应用中途失败：${r.error}`);
      lines.push(
        r.undo === 'available'
          ? '已经发生的写入记在撤销快照里，可以点「撤销上一次」还原。'
          : r.undo === 'unknown'
            ? '读不到撤销快照，可能已经移动了一部分；刷新页面后如果「撤销上一次」能用，可以撤销。'
            : '撤销快照没有存下，应当没有发生写入。',
      );
  }
}

async function undo(lines: string[], flush: () => void): Promise<void> {
  // 撤销会把视频移回去，之前生成的方案里记的「视频现在在哪个收藏夹」就过时了，不能再应用
  current = null;
  lines.push('开始撤销…');
  flush();
  const r = await undoLastBiliPlan(tabDeps(lines), devPolicy);
  switch (r.kind) {
    case 'busy':
      lines.push('另一个页面正在整理 B 站收藏夹，没有执行任何写操作。');
      return;
    case 'nothing':
      lines.push('没有可以撤销的 Bilibili 整理记录。');
      return;
    case 'account-changed':
      lines.push('当前登录的 B 站账号和上次整理时不是同一个，请换回原来的账号再撤销。没有执行任何写操作。');
      return;
    case 'done':
      if (r.leftover.length === 0) {
        lines.push('撤销完成。', ORDER_NOTE);
        return;
      }
      lines.push('撤销完成，但有以下项没做成，需要手动处理（撤销记录已保留，处理后可以再点一次「撤销上一次」）：');
      for (const l of r.leftover) lines.push(`- ${l}`);
  }
}

/** 统一处理按钮禁用、输出和异常 */
function run(title: string, task: (lines: string[], flush: () => void) => Promise<void>, granted?: Promise<boolean>) {
  for (const id of BUTTONS) $<HTMLButtonElement>(id).disabled = true;
  const lines = [title, `日期：${new Date().toISOString()}`, ''];
  const flush = () => ($<HTMLTextAreaElement>('bilio-out').value = lines.join('\n'));
  flush();
  status('运行中…');
  void (async () => {
    try {
      if (granted && !(await granted)) {
        lines.push('用户拒绝了 scripting 或 bilibili.com 的访问权限，已停止。');
        return;
      }
      await task(lines, flush);
    } catch (e) {
      lines.push(`出错：${describeError(e)}`);
    } finally {
      flush();
      status('完成。点「复制结果」，把内容贴给 Claude。');
      for (const id of BUTTONS) $<HTMLButtonElement>(id).disabled = false;
    }
  })();
}

/** 必须在用户手势内同步发起，前面不能有 await */
const requestAccess = requestBiliAccess;

$('bilio-plan').addEventListener('click', () => {
  const granted = requestAccess();
  current = null;
  run('Bilibili 整理 · 生成方案', generate, granted);
});

$('bilio-apply').addEventListener('click', () => {
  if (!current) {
    status('还没有生成方案，请先点「生成方案」。');
    return;
  }
  if (!$<HTMLInputElement>('bilio-real').checked) {
    $<HTMLTextAreaElement>('bilio-out').value += '\n\n未勾选，没有执行任何写操作';
    status('未勾选「真的应用」，没有执行任何写操作。');
    return;
  }
  // 一个方案只能应用一次：在任何 await 之前就清空，连点或失败后都不会再用它写第二次
  const picked = current;
  current = null;
  const granted = requestAccess();
  run('Bilibili 整理 · 应用', (lines, flush) => apply(lines, flush, picked), granted);
});

$('bilio-undo').addEventListener('click', () => {
  const granted = requestAccess();
  run('Bilibili 整理 · 撤销上一次', undo, granted);
});

$('bilio-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($<HTMLTextAreaElement>('bilio-out').value);
  status('已复制');
});
