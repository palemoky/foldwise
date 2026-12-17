import type { BookmarkMeta, FolderNode, OrganizePlan } from '@sb/shared';
import { createEngines } from './ai/engines';
import { fallbacksOf, NoEngineError, organizeWith, planEngines } from './ai/resolve';
import { ENGINE_LABELS, type EngineId } from './ai/types';
import { countBookmarks } from './bookmarks';
import { applyOrganize, BusyError, loadOrganizeUndo, ORGANIZE_UNDO_KEY, readForOrganize, StalePlanError, undoOrganize } from './write-flow';

// 整理流程放在独立标签页而不是 popup：popup 一失焦就销毁，分批跑模型的几分钟里必然中断

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

function setMsg(text: string, isError = false) {
  const el = $('msg');
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
}

const engines = createEngines();
/** 整理页生成的方案 jobId 带这个前缀，和收藏时采纳建议的 adopt: 区分开 */
const LOCAL_JOB_PREFIX = 'local:';

// ---- 引擎状态 ----

async function refreshEngines() {
  const { order, statuses } = await planEngines(engines);

  const summary = $('engine-summary');
  summary.textContent = '';
  if (order.length === 0) {
    summary.textContent = '还没有可用的 AI 引擎。请到设置里填写自己的 API Key，或者下载 Chrome 本地模型：';
  } else {
    summary.append('将使用：');
    const b = document.createElement('b');
    b.textContent = ENGINE_LABELS[order[0]];
    summary.append(b);
    if (order.length > 1) summary.append(`；失败时改用 ${order.slice(1).map((id) => ENGINE_LABELS[id]).join('、')}`);
  }

  const list = $('engine-list');
  list.textContent = '';
  for (const s of statuses) {
    const row = document.createElement('div');
    row.className = order[0] === s.id ? 'engine picked' : 'engine';
    const name = document.createElement('span');
    name.textContent = s.label;
    const tag = document.createElement('span');
    tag.className = s.availability.state === 'ready' ? 'tag ok' : 'tag';
    tag.textContent = s.availability.state === 'ready' ? '可用' : s.availability.reason;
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
/** baseJobId：开始生成时的撤销快照是哪一次整理的，应用时用来发现方案已经过时 */
let currentPlan: { jobId: string; plan: OrganizePlan; baseJobId: string | undefined } | null = null;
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
  let baseJobId: string | undefined;
  try {
    const all = await readForOrganize();
    ({ bookmarks, folderTree, baseJobId } = all);
    folderPathCache = all.folderPaths;
    if (bookmarks.length === 0) throw new Error('没有可整理的书签');
  } catch (err) {
    running = false;
    abortController = null;
    show('start', true);
    const text = err instanceof Error ? err.message : String(err);
    return setMsg(text, true);
  }
  show('preview', false);
  show('working', true);
  setProgress(0, 0);
  setMsg('');
  try {
    const { value: plan, engineId, fallbacks } = await organizeWith(
      engines,
      { bookmarks, folderTree },
      { signal: controller.signal, onProgress: setProgress },
    );
    currentPlan = { jobId: `${LOCAL_JOB_PREFIX}${crypto.randomUUID()}`, plan, baseJobId };
    const notes: string[] = [];
    for (const f of fallbacks) notes.push(`${ENGINE_LABELS[f.engineId]}失败（${f.error}），已改用${ENGINE_LABELS[engineId]}`);
    if (!renderPlan(plan, bookmarks, engineId)) {
      notes.push(`${ENGINE_LABELS[engineId]}认为收藏夹已经很整齐，没有需要移动的书签 🎉`);
    }
    setMsg(notes.join('；'));
  } catch (err) {
    show('start', true);
    if (controller.signal.aborted) setMsg('已取消');
    else if (err instanceof NoEngineError) {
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

/** 显示预览。没有要移动的书签时不显示，返回 false，由调用方告诉用户 */
function renderPlan(plan: OrganizePlan, bookmarks: BookmarkMeta[], engineId: EngineId): boolean {
  const byId = new Map(bookmarks.map((b) => [b.id, b]));
  const tempTitles = new Map(plan.createFolders.map((f) => [f.tempId, f]));
  const list = $('plan-list');
  list.textContent = '';

  if (plan.moves.length === 0) {
    currentPlan = null;
    show('start', true);
    return false;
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
  return true;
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
  const attempt = currentPlan;
  const { jobId, plan, baseJobId } = attempt;
  currentPlan = null;
  try {
    const { skipped } = await applyOrganize(jobId, plan, baseJobId);
    const skippedNote = skipped.length > 0 ? `，有 ${skipped.length} 项无法执行已跳过` : '';
    setMsg(`整理完成 ✅${skippedNote}。不满意可以撤销`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (err instanceof BusyError) {
      // 没拿到锁，一个字都没写：留着预览，等另一个页面完成后可以再点
      currentPlan = attempt;
      running = false;
      $<HTMLButtonElement>('apply-btn').disabled = false;
      $<HTMLButtonElement>('cancel-btn').disabled = false;
      return setMsg(reason, true);
    }
    // 只有存下来的快照属于这一次整理时才说「可撤销」，避免用户撤掉的其实是上一次整理
    const partial = (await loadOrganizeUndo())?.jobId === jobId;
    setMsg(
      err instanceof StalePlanError ? reason : partial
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
});

$('cancel-btn').addEventListener('click', () => {
  if (running) return;
  currentPlan = null;
  show('preview', false);
  show('start', true);
  setMsg('已放弃该方案，书签没有被改动');
});

async function refreshUndo() {
  show('undo-btn', !!(await loadOrganizeUndo()));
}
// 在另一个整理页应用或撤销之后，这里的撤销按钮跟着变
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ORGANIZE_UNDO_KEY in changes && !running) void refreshUndo();
});

$('undo-btn').addEventListener('click', async () => {
  if (running) return;
  running = true;
  const btn = $<HTMLButtonElement>('undo-btn');
  btn.disabled = true;
  $<HTMLButtonElement>('organize-btn').disabled = true;
  try {
    const undone = await undoOrganize();
    setMsg(undone ? '已恢复到整理前的状态' : '没有可撤销的整理，可能已经在另一个页面撤销过了');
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
