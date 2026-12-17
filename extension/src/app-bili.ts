// 整理页的 Bilibili 收藏夹面板，以及「浏览器书签 / Bilibili 收藏夹」的来源切换。
// 流程在 bilibili/flow.ts；这里只管 DOM、权限申请（必须在点击里同步发起）和 B 站标签页的收尾。
// 所有文字用 textContent 设置；界面上不出现 mid、用户名、csrf、cookie。
import { isBookmarkRunning } from './app';
import { createEngines } from './ai/engines';
import { fallbacksOf, NoEngineError, planEngines } from './ai/resolve';
import { getSettings } from './ai/settings';
import { ENGINE_LABELS, type EngineId } from './ai/types';
import { createBiliClient, type BiliFolder } from './bilibili/api';
import {
  applyPreparedPlan,
  chromeUndoStore,
  generateBiliPlan,
  listSelectableFolders,
  policyForMode,
  undoLastBiliPlan,
  type BiliConnection,
  type BiliFlowDeps,
  type BiliGenerateResult,
  type FolderRole,
  type PreparedBiliPlan,
} from './bilibili/flow';
import { openBiliSession, requestBiliAccess, withBiliLock, type BiliSession } from './bilibili/session';
import { createTabFetch, readCsrfInTab } from './bilibili/transport';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);
const button = (id: string) => $<HTMLButtonElement>(id);

const policy = policyForMode(import.meta.env.MODE);
const engines = createEngines();
const ORDER_NOTE = '撤销会把视频移回原收藏夹，但会排到最前，不恢复原来的顺序';

// ---- 来源切换 ----

let biliRunning = false;

const sourceInputs = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[name="source"]'));

function setSource(source: 'bookmarks' | 'bili') {
  show('panel-bookmarks', source === 'bookmarks');
  show('panel-bili', source === 'bili');
  for (const input of sourceInputs()) {
    input.parentElement?.classList.toggle('on', input.value === source);
  }
  if (source === 'bili') {
    void refreshBiliEngine();
    void refreshBiliUndo();
  }
}

for (const input of sourceInputs()) {
  input.addEventListener('change', () => {
    const current = input.value === 'bili' ? 'bookmarks' : 'bili';
    // 进行中的生成 / 应用 / 撤销所在的面板被藏起来，用户就看不到进度和结果了
    if (isBookmarkRunning() || biliRunning) {
      for (const other of sourceInputs()) {
        other.checked = other.value === current;
      }
      $('source-msg').textContent = '当前操作还在进行，结束后才能切换';
      return;
    }
    $('source-msg').textContent = '';
    setSource(input.value === 'bili' ? 'bili' : 'bookmarks');
  });
}

function setSwitchDisabled(disabled: boolean) {
  for (const input of sourceInputs()) input.disabled = disabled;
}

// ---- B 站标签页 ----

/** 本页开着的 B 站会话；页面关闭时尽力把后台开的标签页关掉 */
const openSessions = new Set<BiliSession>();

async function connectBili(): Promise<BiliConnection> {
  const session = await openBiliSession();
  openSessions.add(session);
  const { tabId } = session;
  return {
    client: (options) =>
      createBiliClient({ ...options, fetch: createTabFetch(tabId), getCsrf: () => readCsrfInTab(tabId) }),
    close: async () => {
      openSessions.delete(session);
      await session.close();
    },
  };
}

const deps: BiliFlowDeps = { connect: connectBili, store: chromeUndoStore, lock: withBiliLock };

window.addEventListener('pagehide', () => {
  for (const s of openSessions) void s.close();
});
window.addEventListener('beforeunload', (e) => {
  if (biliRunning) e.preventDefault();
});

// ---- 消息 ----

function setMsg(text: string, isError = false, items: string[] = []) {
  const el = $('bili-msg');
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
  const list = $('bili-msg-list');
  list.textContent = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    list.append(li);
  }
  show('bili-msg-list', items.length > 0);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---- 引擎 ----

/** 实测本地模型按视频标题归类不准，这句话只在轮到本地模型时出现 */
const LOCAL_MODEL_NOTE = 'Chrome 本地模型按视频标题归类不够准，建议在设置里填写自己的 API Key。';

let engineOrder: EngineId[] = [];

async function refreshBiliEngine() {
  try {
    engineOrder = (await planEngines(engines)).order;
  } catch {
    engineOrder = [];
  }
  const el = $('bili-engine');
  if (engineOrder.length === 0) {
    el.textContent = '还没有可用的 AI 引擎。请到设置里填写自己的 API Key，或者下载 Chrome 本地模型';
    el.className = 'msg err';
  } else {
    const rest = engineOrder.slice(1).map((id) => ENGINE_LABELS[id]);
    el.textContent =
      `B 站整理将使用：${ENGINE_LABELS[engineOrder[0]]}` +
      (rest.length ? `；失败时改用 ${rest.join('、')}` : '') +
      '。' +
      (engineOrder[0] === 'local' ? LOCAL_MODEL_NOTE : '');
    el.className = 'msg';
  }
  updatePlanButton();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !biliRunning) void refreshBiliEngine();
});

// ---- 运行状态 ----

const BUTTONS = ['bili-connect-btn', 'bili-plan-btn', 'bili-apply-btn', 'bili-cancel-btn', 'bili-undo-btn'];

/** 同一时间只跑一个操作；结束时恢复按钮。task 里的异常统一显示 */
async function runBili(task: () => Promise<void>) {
  biliRunning = true;
  setSwitchDisabled(true);
  for (const id of BUTTONS) button(id).disabled = true;
  try {
    await task();
  } catch (e) {
    setMsg(errorText(e), true);
  } finally {
    biliRunning = false;
    setSwitchDisabled(false);
    for (const id of BUTTONS) button(id).disabled = false;
    updatePlanButton();
    await refreshBiliUndo();
  }
}

// ---- 1. 连接、列收藏夹 ----

function folderRoles(): { id: number; role: FolderRole }[] {
  return Array.from(document.querySelectorAll<HTMLSelectElement>('#bili-folder-list select')).map((s) => ({
    id: Number(s.dataset.folderId),
    role: s.value as FolderRole,
  }));
}
/** 参与整理的收藏夹：只有它们会被读取和写入 */
const selectedIds = () => folderRoles().filter((r) => r.role !== 'none').map((r) => r.id);
/** 其中要打散重新归类的 */
const pileIds = () => folderRoles().filter((r) => r.role === 'pile').map((r) => r.id);

function updatePlanButton() {
  if (biliRunning) return;
  button('bili-plan-btn').disabled = engineOrder.length === 0 || pileIds().length === 0;
}

function renderFolders(folders: BiliFolder[]) {
  const list = $('bili-folder-list');
  list.textContent = '';
  for (const f of folders) {
    const row = document.createElement('label');
    row.className = 'folder';
    // 每个收藏夹要用户说清楚怎么对待，正式构建默认不参与。名字不能当分类的（默认收藏夹）只能选「打散」
    const box = document.createElement('select');
    box.dataset.folderId = String(f.id);
    const roles: [FolderRole, string][] = [
      ['none', '不参与'],
      ['pile', '打散重新归类'],
    ];
    if (policy.displayTitle(f).trim()) roles.push(['category', '保留为分类']);
    for (const [value, label] of roles) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      box.append(option);
    }
    box.value = policy.defaultRole;
    box.addEventListener('change', updatePlanButton);
    const name = document.createElement('span');
    name.textContent = f.isDefault ? `${f.title}（默认收藏夹）` : f.title;
    const count = document.createElement('span');
    count.className = 'muted';
    count.textContent = `${f.mediaCount} 个视频`;
    row.append(box, name, count);
    list.append(row);
  }
  show('bili-pick', true);
}

const ACCESS_DENIED = '没有获得访问 bilibili.com 的权限，已停止';

button('bili-connect-btn').addEventListener('click', () => {
  if (biliRunning) return;
  // 必须在点击里同步申请，前面不能有 await
  const granted = requestBiliAccess();
  void runBili(async () => {
    if (!(await granted)) return setMsg(ACCESS_DENIED, true);
    clearPlan();
    show('bili-pick', false);
    setMsg('正在读取收藏夹…');
    const folders = await listSelectableFolders(deps, policy);
    renderFolders(folders);
    setMsg(folders.length ? `读到 ${folders.length} 个收藏夹，${policy.defaultRole === 'pile' ? '已全部设为「打散重新归类」，可以改' : '给要整理的选一种处理方式'}` : '没有可以整理的收藏夹');
  });
});

// ---- 2. 生成方案 ----

/** 生成后、应用前的方案。一个方案只能应用一次，点「应用」时立刻清空 */
let current: PreparedBiliPlan | null = null;
let abortController: AbortController | null = null;

function clearPlan() {
  current = null;
  show('bili-preview', false);
}

function setProgress(done: number, total: number) {
  $<HTMLProgressElement>('bili-progress').value = total > 0 ? done / total : 0;
  $('bili-progress-text').textContent = total > 0 ? `AI 正在分析：${done}/${total}` : 'AI 正在分析…';
}

button('bili-plan-btn').addEventListener('click', () => {
  if (biliRunning) return;
  const ids = selectedIds();
  if (ids.length === 0) return setMsg('请至少选一个要整理的收藏夹', true);
  const piles = pileIds();
  if (piles.length === 0) {
    return setMsg('请至少把一个收藏夹设为「打散重新归类」：只有它里面的视频会被重新分配', true);
  }
  const granted = requestBiliAccess();
  const controller = new AbortController();
  abortController = controller;
  void runBili(async () => {
    if (!(await granted)) return setMsg(ACCESS_DENIED, true);
    clearPlan();
    setMsg('');
    show('bili-working', true);
    $<HTMLProgressElement>('bili-progress').removeAttribute('value');
    $('bili-progress-text').textContent = '正在读取选中的收藏夹…';
    try {
      const result = await generateBiliPlan(deps, policy, engines, ids, {
        piles,
        signal: controller.signal,
        onStage: (stage) => stage === 'model' && setProgress(0, 0),
        onProgress: setProgress,
      });
      renderPlan(result);
    } catch (e) {
      if (controller.signal.aborted) return setMsg('已取消，收藏夹没有被改动');
      if (e instanceof NoEngineError) {
        await refreshBiliEngine();
        return setMsg(e.message, true);
      }
      const earlier = fallbacksOf(e).map((f) => `${ENGINE_LABELS[f.engineId]}：${f.error}`);
      setMsg(`生成失败：${[...earlier, errorText(e)].join('；')}`, true);
    } finally {
      abortController = null;
      show('bili-working', false);
    }
  });
});

button('bili-abort-btn').addEventListener('click', () => abortController?.abort());

// ---- 3. 预览 ----

function li(text: string): HTMLLIElement {
  const el = document.createElement('li');
  el.textContent = text;
  return el;
}

function renderPlan(result: BiliGenerateResult) {
  const { prepared, lib, dropped, engineId, fallbacks } = result;
  const { plan } = prepared;

  const notes: string[] = [];
  if (lib.skipped.duplicates > 0) {
    notes.push(`${lib.skipped.duplicates} 个视频同时在多个选中的收藏夹里，这次不整理它们`);
  }
  if (lib.skipped.invalid > 0) notes.push(`${lib.skipped.invalid} 个失效视频，不参与整理`);
  for (const f of fallbacks) notes.push(`${ENGINE_LABELS[f.engineId]}失败（${f.error}），已改用下一档`);

  if (lib.videos.length === 0) return setMsg('选中的收藏夹里没有可以整理的视频', false, notes);
  if (plan.moves.length === 0) {
    return setMsg(`AI（${engineId ? ENGINE_LABELS[engineId] : '未知'}）认为这些收藏夹已经很整齐，没有需要移动的视频`, false, [
      ...notes,
      ...dropped,
    ]);
  }

  // 用自己的 Key 时写出模型名：同一个 Key 换个模型结果可以差很多，排查「这次怎么分成这样」时要先知道是谁分的
  const summary = $('bili-plan-summary');
  summary.textContent =
    `${plan.moves.length} 个视频待移动` +
    (plan.createFolders.length ? `，新建 ${plan.createFolders.length} 个收藏夹` : '') +
    (engineId ? ` · 由${ENGINE_LABELS[engineId]}生成` : '');
  if (engineId === 'byok') {
    void getSettings().then((s) => {
      if (s.byok?.model) summary.textContent += `（${s.byok.model}）`;
    });
  }

  const staying = lib.videos.length - plan.moves.length;
  if (staying > 0) notes.push(`${staying} 个视频没有合适的去处或看不出主题，留在原收藏夹不动`);

  // 几乎所有视频都进了同一个收藏夹，等于没分类：多半是模型这次答坏了，别让用户照着应用
  const perTarget = new Map<number | string, number>();
  for (const m of plan.moves) perTarget.set(m.toFolderId, (perTarget.get(m.toFolderId) ?? 0) + 1);
  const biggest = Math.max(...perTarget.values());
  if (plan.moves.length >= 6 && biggest / plan.moves.length >= 0.8) {
    notes.unshift(
      `这个方案把 ${plan.moves.length} 个视频里的 ${biggest} 个放进了同一个收藏夹，多半不是你想要的结果。建议点「放弃」后重新生成，或在设置里换一个引擎`,
    );
  }

  const noteList = $('bili-notes');
  noteList.textContent = '';
  if (engineId === 'local') notes.unshift(`${LOCAL_MODEL_NOTE}应用前请逐条看一下预览`);
  for (const n of [...notes, ORDER_NOTE]) noteList.append(li(n));
  if (plan.createFolders.length) noteList.append(li('新建的收藏夹是私密的'));

  const droppedList = $('bili-dropped');
  droppedList.textContent = '';
  for (const d of dropped) droppedList.append(li(d));
  $('bili-dropped-summary').textContent = `模型给出的 ${dropped.length} 条操作不合法，已丢弃（点开看原因）`;
  show('bili-dropped-box', dropped.length > 0);

  const newList = $('bili-new-folder-list');
  newList.textContent = '';
  for (const c of plan.createFolders) newList.append(li(c.title));
  show('bili-new-folders', plan.createFolders.length > 0);

  const folderTitle = new Map(lib.folders.map((f) => [f.id, f.title]));
  const createTitle = new Map(plan.createFolders.map((c) => [c.tempId, c.title]));
  const list = $('bili-plan-list');
  list.textContent = '';
  for (const m of plan.moves) {
    const div = document.createElement('div');
    div.className = 'move';
    const title = document.createElement('div');
    title.textContent = m.video.title;
    const path = document.createElement('div');
    path.className = 'path';
    const to = document.createElement('b');
    to.textContent =
      typeof m.toFolderId === 'number'
        ? (folderTitle.get(m.toFolderId) ?? '未知收藏夹')
        : `${createTitle.get(m.toFolderId) ?? '未知收藏夹'}（新建）`;
    path.append(`${folderTitle.get(m.video.folderId) ?? '未知收藏夹'} → `, to);
    div.append(title, path);
    list.append(div);
  }

  current = prepared;
  setMsg('');
  show('bili-preview', true);
}

// ---- 4. 应用 / 放弃 ----

button('bili-apply-btn').addEventListener('click', () => {
  if (!current || biliRunning) return;
  // 一个方案只能应用一次：在任何 await 之前就清空，连点或失败后都不会再用它写第二次
  const prepared = current;
  current = null;
  const granted = requestBiliAccess();
  void runBili(async () => {
    show('bili-preview', false);
    if (!(await granted)) return setMsg(`${ACCESS_DENIED}。收藏夹没有被改动，要整理请重新生成方案`, true);
    setMsg('正在整理 B 站收藏夹，请不要关闭这个页面…');
    const r = await applyPreparedPlan(deps, policy, prepared);
    switch (r.kind) {
      case 'busy':
        return setMsg('另一个页面正在整理 B 站收藏夹。这次没有改动，要整理请等它结束后重新生成方案', true);
      case 'pending-undo':
        return setMsg('上一次 B 站整理的撤销记录还在。请先点「撤销上次 B 站整理」，再重新生成方案。这次没有改动', true);
      case 'account-changed':
        return setMsg('登录的 B 站账号和生成方案时不同，这次没有改动。请重新读取收藏夹', true);
      case 'done':
        show('bili-pick', false);
        return setMsg(
          `整理完成：新建 ${r.created} 个收藏夹，移动 ${r.moved} 个视频` +
            (r.skipped.length ? `；以下 ${r.skipped.length} 项跳过了` : '') +
            '。不满意可以点「撤销上次 B 站整理」',
          false,
          r.skipped,
        );
      case 'failed':
        show('bili-pick', false);
        switch (r.undo) {
          case 'available':
            return setMsg(`整理中途失败：${r.error}。已经发生的改动可以点「撤销上次 B 站整理」还原`, true);
          case 'unknown':
            return setMsg(
              `整理中途失败：${r.error}。可能已经移动了一部分；刷新页面后如果出现撤销按钮，可以撤销`,
              true,
            );
          case 'untouched':
            return setMsg(`整理没有开始：${r.error}。收藏夹没有被改动`, true);
        }
    }
  });
});

button('bili-cancel-btn').addEventListener('click', () => {
  if (biliRunning) return;
  clearPlan();
  setMsg('已放弃该方案，收藏夹没有被改动');
});

// ---- 5. 撤销 ----

async function refreshBiliUndo() {
  try {
    show('bili-undo-btn', !!(await chromeUndoStore.get()));
  } catch {
    // 读不到存储时不显示按钮，下次刷新再试
  }
}

button('bili-undo-btn').addEventListener('click', () => {
  if (biliRunning) return;
  const granted = requestBiliAccess();
  void runBili(async () => {
    if (!(await granted)) return setMsg(ACCESS_DENIED, true);
    // 撤销会把视频移回去，之前生成的方案里记的「视频在哪个收藏夹」就过时了
    clearPlan();
    show('bili-pick', false);
    setMsg('正在撤销上次 B 站整理，请不要关闭这个页面…');
    const r = await undoLastBiliPlan(deps, policy);
    switch (r.kind) {
      case 'busy':
        return setMsg('另一个页面正在整理 B 站收藏夹，这次没有撤销，请等它结束后再试', true);
      case 'nothing':
        return setMsg('没有可以撤销的 B 站整理记录');
      case 'account-changed':
        return setMsg('当前登录的 B 站账号和上次整理时不是同一个，请换回原来的账号再撤销', true);
      case 'done':
        if (r.leftover.length === 0) return setMsg(`已撤销。${ORDER_NOTE}`);
        return setMsg(
          '撤销完成，但以下几项没做成，需要手动处理（撤销记录已保留，处理后可以再点一次撤销）：',
          true,
          r.leftover,
        );
    }
  });
});

// ---- 初始化 ----

if (policy.note) {
  $('bili-dev-note').textContent = policy.note;
  show('bili-dev-note', true);
}
setSource('bookmarks');
void refreshBiliUndo();
