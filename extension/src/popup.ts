import type { PendingSuggestion } from './background';
import { createEngines } from './ai/engines';
import { planEngines } from './ai/resolve';
import { ENGINE_LABELS } from './ai/types';
import { ADOPT_UNDO_KEY, adoptSuggestion, countBookmarks, undoPlan, type UndoSnapshot } from './bookmarks';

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

async function renderLastSuggestion() {
  const { lastSuggestion } = (await chrome.storage.session.get('lastSuggestion')) as {
    lastSuggestion?: PendingSuggestion;
  };
  const el = $('last-suggestion');
  el.textContent = '';
  if (!lastSuggestion) return show('last-suggestion', false);

  const { bookmarkId, bookmarkTitle, suggestion, engineId, target } = lastSuggestion;
  el.append(`「${bookmarkTitle}」建议归入 ${target}（${ENGINE_LABELS[engineId]}）`);
  const btn = document.createElement('button');
  btn.textContent = '采纳';
  btn.style.marginLeft = '6px';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    // 同一条建议在系统通知上还有一个「采纳」按钮。这里处理过之后要让它失效，
    // 否则再点一次会重复新建文件夹，并覆盖这一次的撤销快照
    const retire = async () => {
      await chrome.storage.session.remove(['lastSuggestion', `pending:${bookmarkId}`]);
      chrome.notifications.clear(`suggest:${bookmarkId}`);
    };
    try {
      await retire();
      const snapshot = await adoptSuggestion(bookmarkId, suggestion);
      await renderAdoptUndo(`已把「${bookmarkTitle}」移到 ${target}`, snapshot.jobId);
    } catch (err) {
      el.textContent = `没能移动：${err instanceof Error ? err.message : String(err)}`;
    }
  });
  el.append(btn);
  show('last-suggestion', true);
}

/** 采纳之后给一次撤销机会 */
async function renderAdoptUndo(text: string, jobId: string) {
  const el = $('last-suggestion');
  el.textContent = `${text} `;
  const undo = document.createElement('a');
  undo.href = '#';
  undo.textContent = '撤销';
  undo.addEventListener('click', async (e) => {
    e.preventDefault();
    const { [ADOPT_UNDO_KEY]: snapshot } = (await chrome.storage.local.get(ADOPT_UNDO_KEY)) as {
      [key: string]: UndoSnapshot | undefined;
    };
    // 只撤销刚才这一条：期间后台可能又采纳了别的建议，快照已经换成那一条的了
    if (snapshot?.jobId !== jobId) {
      el.textContent = '这条已经不能撤销了';
      return;
    }
    await undoPlan(snapshot);
    await chrome.storage.local.remove(ADOPT_UNDO_KEY);
    el.textContent = '已撤销';
  });
  el.append(undo);
  show('last-suggestion', true);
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
void refreshEngineLine();
