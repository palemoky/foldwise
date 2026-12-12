import type { BookmarkMeta, FolderNode, OrganizePlan } from '@sb/shared';
import { api } from './api';
import { createEngines } from './ai/engines';
import { EngineChangedError, fallbacksOf, NoEngineError, organizeWith, planEngines } from './ai/resolve';
import { ENGINE_LABELS, type EngineId } from './ai/types';
import { applyPlan, collectAll, countBookmarks, undoPlan, type UndoSnapshot } from './bookmarks';

// 整理流程放在独立标签页而不是 popup：popup 一失焦就销毁，分批跑模型的几分钟里必然中断

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

function setMsg(text: string, isError = false) {
  const el = $('msg');
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
}

const engines = createEngines();
/** 本地生成的 jobId 带这个前缀；不带的是后端（积分档）的任务，应用和撤销时要回报状态 */
const LOCAL_JOB_PREFIX = 'local:';
const isCloudJob = (jobId: string) => !jobId.startsWith(LOCAL_JOB_PREFIX) && !jobId.startsWith('adopt:');

/** 积分档的计费规则（与 worker/src/billing.ts 的 organizeCost 一致），只用于开始前的提示 */
const estimateCloudCost = (count: number) => Math.max(1, Math.ceil(count / 10));

// ---- 引擎状态 ----

/** 用户看到并据此点「生成」的引擎顺序。运行时实际要用的超出它，organizeWith 会拒绝 */
let shownOrder: EngineId[] = [];

async function refreshEngines() {
  const { order, statuses } = await planEngines(engines);
  shownOrder = order;

  const summary = $('engine-summary');
  summary.textContent = '';
  if (order.length === 0) {
    summary.textContent = '还没有可用的 AI 引擎。请先设置一种：';
  } else {
    summary.append('将使用：');
    const b = document.createElement('b');
    b.textContent = ENGINE_LABELS[order[0]];
    summary.append(b);
    if (order[0] === 'cloud') summary.append('（会扣账户积分）');
    else if (order.length > 1) summary.append(`；失败时改用 ${order.slice(1).map((id) => ENGINE_LABELS[id]).join('、')}`);
  }

  const list = $('engine-list');
  list.textContent = '';
  for (const s of statuses) {
    const row = document.createElement('div');
    row.className = order[0] === s.id ? 'engine picked' : 'engine';
    const name = document.createElement('span');
    name.textContent = s.label;
    const tag = document.createElement('span');
    tag.className = s.availability.state === 'ready' ? (s.id === 'cloud' ? 'tag cost' : 'tag ok') : 'tag';
    tag.textContent =
      s.availability.state === 'ready' ? (s.id === 'cloud' ? '可用 · 扣积分' : '可用 · 免费') : s.availability.reason;
    row.append(name, tag);
    list.append(row);
  }
  $<HTMLButtonElement>('organize-btn').disabled = order.length === 0;
}

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  void chrome.runtime.openOptionsPage();
});
// 从设置页切回来时状态可能已经变了
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !running) void refreshEngines();
});

// ---- 生成方案 ----

let running = false;
/** 来源切换（app-bili.ts）据此判断书签这边是否有操作在进行 */
export const isBookmarkRunning = () => running;
let abortController: AbortController | null = null;
let currentPlan: { jobId: string; plan: OrganizePlan } | null = null;
let folderPathCache = new Map<string, string>();

async function refreshStats() {
  $('stats').textContent = `共 ${countBookmarks(await chrome.bookmarks.getTree())} 条书签`;
}

$('organize-btn').addEventListener('click', async () => {
  // 同一时间只允许一个「生成 / 应用 / 撤销」在跑：第一行就同步上锁，挡住双击
  if (running) return;
  running = true;
  const controller = new AbortController();
  abortController = controller;
  show('start', false);
  let bookmarks: BookmarkMeta[];
  let folderTree: FolderNode[];
  try {
    const all = await collectAll();
    ({ bookmarks, folderTree } = all);
    folderPathCache = all.folderPaths;
    if (bookmarks.length === 0) throw new Error('没有可整理的书签');
    // 会花钱的那一档，开始前再确认一次
    if (
      shownOrder[0] === 'cloud' &&
      !confirm(`这次整理会使用账户积分，${bookmarks.length} 条书签预计扣 ${estimateCloudCost(bookmarks.length)} 积分。继续吗？`)
    ) {
      throw new Error('');
    }
  } catch (err) {
    running = false;
    abortController = null;
    show('start', true);
    const text = err instanceof Error ? err.message : String(err);
    return setMsg(text, !!text);
  }
  // 积分档的请求发出后无法撤回（照样扣费、照样返回方案），所以这一档不显示「取消」
  show('abort-btn', shownOrder[0] !== 'cloud');
  show('preview', false);
  show('working', true);
  setProgress(0, 0);
  setMsg('');
  try {
    const { value: plan, engineId, fallbacks } = await organizeWith(
      engines,
      { bookmarks, folderTree },
      { signal: controller.signal, onProgress: setProgress },
      shownOrder,
    );
    const cloudJob = engineId === 'cloud' ? engines.cloud.lastJob : null;
    currentPlan = { jobId: cloudJob?.jobId ?? `${LOCAL_JOB_PREFIX}${crypto.randomUUID()}`, plan };
    renderPlan(plan, bookmarks, engineId);

    const notes: string[] = [];
    for (const f of fallbacks) notes.push(`${ENGINE_LABELS[f.engineId]}失败（${f.error}），已改用${ENGINE_LABELS[engineId]}`);
    if (cloudJob) notes.push(`已扣 ${cloudJob.cost} 积分，余额 ${cloudJob.balance}`);
    setMsg(notes.join('；'));
  } catch (err) {
    show('start', true);
    if (controller.signal.aborted) setMsg('已取消');
    else if (err instanceof NoEngineError || err instanceof EngineChangedError) {
      setMsg(err.message, true);
      await refreshEngines();
    } else {
      const earlier = fallbacksOf(err).map((f) => `${ENGINE_LABELS[f.engineId]}：${f.error}`);
      const last = err instanceof Error ? err.message : String(err);
      setMsg(`生成失败：${[...earlier, last].join('；')}`, true);
    }
  } finally {
    running = false;
    abortController = null;
    show('working', false);
  }
});

$('abort-btn').addEventListener('click', () => abortController?.abort());

function setProgress(done: number, total: number) {
  $<HTMLProgressElement>('progress').value = total > 0 ? done / total : 0;
  $('progress-text').textContent = total > 0 ? `AI 正在分析：${done}/${total}` : 'AI 正在分析…';
}

// ---- 预览 ----

function renderPlan(plan: OrganizePlan, bookmarks: BookmarkMeta[], engineId: EngineId) {
  const byId = new Map(bookmarks.map((b) => [b.id, b]));
  const tempTitles = new Map(plan.createFolders.map((f) => [f.tempId, f]));
  const list = $('plan-list');
  list.textContent = '';

  if (plan.moves.length === 0) {
    currentPlan = null;
    show('start', true);
    setMsg(`AI（${ENGINE_LABELS[engineId]}）认为你的收藏夹已经很整齐，没有需要移动的书签 🎉`);
    return;
  }

  $('plan-summary').textContent =
    `${plan.moves.length} 条书签待移动` +
    (plan.createFolders.length ? `，新建 ${plan.createFolders.length} 个文件夹` : '') +
    ` · 由${ENGINE_LABELS[engineId]}生成`;

  for (const m of plan.moves) {
    const b = byId.get(m.bookmarkId);
    const created = tempTitles.get(m.toFolderId);
    const target = created
      ? `${folderPathCache.get(created.parentId) ?? ''}/${created.title}（新建）`
      : (folderPathCache.get(m.toFolderId) ?? m.toFolderId);

    const div = document.createElement('div');
    div.className = 'move';
    const title = document.createElement('div');
    title.textContent = b?.title || b?.url || m.bookmarkId;
    const path = document.createElement('div');
    path.className = 'path';
    const to = document.createElement('b');
    to.textContent = target;
    path.append(`${folderPathCache.get(b?.parentId ?? '') ?? '未知'} → `, to);
    div.append(title, path);
    list.append(div);
  }
  $<HTMLButtonElement>('apply-btn').disabled = false;
  show('preview', true);
}

// ---- 应用 / 放弃 / 撤销 ----

$('apply-btn').addEventListener('click', async () => {
  if (!currentPlan || running) return;
  running = true;
  $<HTMLButtonElement>('apply-btn').disabled = true;
  // 应用进行中不能放弃、不能再生成、不能撤销：它们都会和正在进行的写入抢同一份撤销快照
  $<HTMLButtonElement>('cancel-btn').disabled = true;
  setMsg('正在移动书签，请不要关闭这个页面…');
  // 一个方案只允许应用一次：无论成功失败都先清掉。
  // 否则失败后再点一次，applyPlan 开头的空快照会覆盖第一次的撤销记录，已做的移动就撤不回去了
  const { jobId, plan } = currentPlan;
  currentPlan = null;
  try {
    const { skipped } = await applyPlan(jobId, plan, (s) => chrome.storage.local.set({ undoSnapshot: s }));
    const skippedNote = skipped.length > 0 ? `，有 ${skipped.length} 项无法执行已跳过` : '';
    setMsg(`整理完成 ✅${skippedNote}。不满意可以撤销`);
  } catch (err) {
    // 只有存下来的快照属于这一次整理时才说「可撤销」，避免用户撤掉的其实是上一次整理
    const { undoSnapshot } = (await chrome.storage.local.get('undoSnapshot')) as { undoSnapshot?: UndoSnapshot };
    const reason = err instanceof Error ? err.message : String(err);
    setMsg(
      undoSnapshot?.jobId === jobId
        ? `整理中断：${reason}。已完成的部分可以点「撤销」恢复；要重试请重新生成方案`
        : `整理没有开始：${reason}。书签没有被改动`,
      true,
    );
  }
  running = false;
  $<HTMLButtonElement>('cancel-btn').disabled = false;
  show('preview', false);
  show('start', true);
  await refreshUndo();
  await refreshStats();
  // 向后端回报状态只用于追溯，失败不影响已经完成的整理
  if (isCloudJob(jobId)) await api('/organize/apply', { jobId }).catch(() => {});
});

$('cancel-btn').addEventListener('click', () => {
  if (running) return;
  currentPlan = null;
  show('preview', false);
  show('start', true);
  setMsg('已放弃该方案，书签没有被改动');
});

async function refreshUndo() {
  const { undoSnapshot } = await chrome.storage.local.get('undoSnapshot');
  show('undo-btn', !!undoSnapshot);
}

$('undo-btn').addEventListener('click', async () => {
  const { undoSnapshot } = (await chrome.storage.local.get('undoSnapshot')) as { undoSnapshot?: UndoSnapshot };
  if (!undoSnapshot) return refreshUndo();
  if (running) return;
  running = true;
  const btn = $<HTMLButtonElement>('undo-btn');
  btn.disabled = true;
  $<HTMLButtonElement>('organize-btn').disabled = true;
  try {
    await undoPlan(undoSnapshot);
    await chrome.storage.local.remove('undoSnapshot');
    setMsg('已恢复到整理前的状态');
    if (isCloudJob(undoSnapshot.jobId)) await api('/organize/revert', { jobId: undoSnapshot.jobId }).catch(() => {});
  } catch (err) {
    setMsg(`撤销失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    running = false;
    btn.disabled = false;
    await refreshEngines(); // 顺带恢复「生成」按钮的可用状态
    await refreshUndo();
    await refreshStats();
  }
});

// 生成、应用或撤销进行中关闭页面前提醒一下
window.addEventListener('beforeunload', (e) => {
  if (running) e.preventDefault();
});

void refreshStats();
void refreshEngines();
void refreshUndo();
