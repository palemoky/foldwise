import { createEngines } from './ai/engines';
import { planEngines } from './ai/resolve';
import { ENGINE_LABELS } from './ai/types';
import { countBookmarks } from './bookmarks';
import { adoptPending, BusyError, loadAdoptUndo, loadLastSuggestion, undoAdopt } from './write-flow';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

function setMsg(id: string, text: string, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.className = isError ? 'msg err' : 'msg';
}

$('open-app').addEventListener('click', () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('app.html') });
});

$('open-options').addEventListener('click', (e) => {
  e.preventDefault();
  void chrome.runtime.openOptionsPage();
});

async function refreshStats() {
  const tree = await chrome.bookmarks.getTree();
  $('stats').textContent = `共 ${countBookmarks(tree)} 条书签`;
}

async function refreshEngineLine() {
  const { order } = await planEngines(createEngines());
  if (order.length === 0) setMsg('engine-line', '还没有可用的 AI 引擎，请到「设置」里填写 API Key 或下载本地模型', true);
  else setMsg('engine-line', `当前引擎：${ENGINE_LABELS[order[0]]}`);
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function renderLastSuggestion() {
  const last = await loadLastSuggestion();
  const el = $('last-suggestion');
  el.textContent = '';
  if (!last) return show('last-suggestion', false);

  const { bookmarkId, bookmarkTitle, engineId, target } = last;
  el.append(`「${bookmarkTitle}」建议归入 ${target}（${ENGINE_LABELS[engineId]}）`);
  const btn = document.createElement('button');
  btn.textContent = '采纳';
  btn.style.marginLeft = '6px';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const { moved } = await adoptPending(bookmarkId);
      if (moved) {
        show('last-suggestion', false);
        await renderAdoptUndo();
      } else {
        el.textContent = `「${bookmarkTitle}」已经在 ${target} 里了`;
      }
    } catch (err) {
      if (err instanceof BusyError) {
        // 建议还在，留着按钮让用户重试
        btn.disabled = false;
        setMsg('adopt-msg', err.message, true);
      } else {
        el.textContent = `没能移动：${reasonOf(err)}`;
      }
    }
  });
  el.append(btn);
  show('last-suggestion', true);
}

/** 最近一次采纳（不管是在这里还是在系统通知上点的）的撤销入口，关掉 popup 再打开也还在 */
async function renderAdoptUndo() {
  setMsg('adopt-msg', '');
  const el = $('adopt-undo');
  el.textContent = '';
  const last = await loadAdoptUndo();
  if (!last) return show('adopt-undo', false);

  el.append(`已把「${last.bookmarkTitle}」移到 ${last.target} `);
  const undo = document.createElement('button');
  undo.className = 'secondary';
  undo.textContent = '撤销';
  undo.addEventListener('click', async () => {
    undo.disabled = true;
    try {
      await undoAdopt(last.moves[0].bookmarkId);
      el.textContent = '已撤销';
    } catch (err) {
      if (err instanceof BusyError) undo.disabled = false;
      setMsg('adopt-msg', `没能撤销：${reasonOf(err)}`, true);
    }
  });
  el.append(undo);
  show('adopt-undo', true);
}

// 仅 dev 构建：调试页入口
if (import.meta.env.MODE === 'development') {
  const a = document.createElement('a');
  a.href = chrome.runtime.getURL('dev.html');
  a.target = '_blank';
  a.textContent = '🛠 调试页';
  a.className = 'muted';
  a.style.cssText = 'display:block;margin-top:12px';
  document.body.append(a);
}

void refreshStats();
void renderLastSuggestion();
void renderAdoptUndo();
void refreshEngineLine();
