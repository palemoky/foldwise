import { createEngines } from './ai/engines';
import { classifyWith, NoEngineError } from './ai/resolve';
import { extractFolderTree } from './bookmarks';
import { probe, runCases } from './dev/spike-core';
import { ADOPTED_NOTICE, adoptPending, BusyError, savePending, SUGGEST_NOTICE, undoAdopt } from './write-flow';

const engines = createEngines();

// 收藏时实时推荐分类：通知形式展示，「采纳」按钮一键移动。
// 和整理页用同一套引擎选择（自己的 Key → 本地模型）；没有可用引擎时不推荐
// 导入书签时 onCreated 会被连续触发几百次，不能每条都去调模型。
// Chrome 同步写入书签时也会先触发 onImportBegan（Chromium 的 ScopedRemoteUpdateBookmarks），所以一并跳过。
// 标记存在 session storage 里：service worker 可能在导入过程中被回收重启
const IMPORTING_KEY = 'importing';
chrome.bookmarks.onImportBegan.addListener(() => void chrome.storage.session.set({ [IMPORTING_KEY]: true }));
chrome.bookmarks.onImportEnded.addListener(() => void chrome.storage.session.remove(IMPORTING_KEY));

chrome.bookmarks.onCreated.addListener(async (id, bookmark) => {
  if (!bookmark.url) return; // 新建文件夹，忽略
  if ((await chrome.storage.session.get(IMPORTING_KEY))[IMPORTING_KEY]) return;

  try {
    const tree = await chrome.bookmarks.getTree();
    const { value: suggestion, engineId } = await classifyWith(engines, {
      title: bookmark.title,
      url: bookmark.url,
      folderTree: extractFolderTree(tree),
    });
    if (!suggestion.folderId && !suggestion.newFolderName) return; // 模型没给出可用的目标
    // 已经在建议的文件夹里就不打扰了
    if (suggestion.folderId && suggestion.folderId === bookmark.parentId) return;

    const target = suggestion.newFolderName
      ? `新文件夹「${suggestion.newFolderName}」`
      : `「${await folderPath(suggestion.folderId!)}」`;

    await savePending({ bookmarkId: id, bookmarkTitle: bookmark.title, suggestion, engineId, target });

    chrome.notifications.create(`${SUGGEST_NOTICE}${id}`, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'Smart Bookmarks 分类建议',
      message: `「${bookmark.title}」建议归入 ${target}`,
      contextMessage: suggestion.reason,
      buttons: [{ title: '采纳' }],
    });
  } catch (err) {
    // 没有可用引擎是正常状态（用户还没设置），不打扰；其他错误也静默降级，不影响正常收藏
    if (!(err instanceof NoEngineError)) console.warn('[smart-bookmarks] classify error', err);
  }
});

chrome.notifications.onButtonClicked.addListener(async (notificationId) => {
  if (notificationId.startsWith(SUGGEST_NOTICE)) await onAdoptClicked(notificationId.slice(SUGGEST_NOTICE.length));
  else if (notificationId.startsWith(ADOPTED_NOTICE)) await onUndoClicked(notificationId.slice(ADOPTED_NOTICE.length));
});

function notify(id: string, message: string, buttons?: { title: string }[]) {
  chrome.notifications.create(id, { type: 'basic', iconUrl: 'icon128.png', title: 'Smart Bookmarks', message, buttons });
}
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function onAdoptClicked(bookmarkId: string) {
  try {
    const { bookmarkTitle, target, moved } = await adoptPending(bookmarkId);
    if (moved) notify(`${ADOPTED_NOTICE}${bookmarkId}`, `已把「${bookmarkTitle}」移到 ${target}`, [{ title: '撤销' }]);
    else notify(`${ADOPTED_NOTICE}${bookmarkId}`, `「${bookmarkTitle}」已经在 ${target} 里了`);
  } catch (err) {
    // 目标文件夹或书签在这期间被删了等情况：要让用户知道没有移动成功
    const hint = err instanceof BusyError ? '。如果这条建议还没被采纳，可以点插件图标再采纳' : '';
    notify(`suggest-failed:${bookmarkId}`, `没能移动书签：${reasonOf(err)}${hint}`);
  }
}

async function onUndoClicked(bookmarkId: string) {
  try {
    await undoAdopt(bookmarkId);
    notify(`undone:${bookmarkId}`, '已撤销，书签回到了原来的位置');
  } catch (err) {
    notify(`undone:${bookmarkId}`, `没能撤销：${reasonOf(err)}`);
  }
}

async function folderPath(folderId: string): Promise<string> {
  const parts: string[] = [];
  let id: string | undefined = folderId;
  while (id && id !== '0') {
    const [node]: chrome.bookmarks.BookmarkTreeNode[] = await chrome.bookmarks.get(id);
    if (node.title) parts.unshift(node.title);
    id = node.parentId;
  }
  return parts.join('/') || folderId;
}

// ---- 仅 dev 构建：供调试页检查 service worker 里能否调用本地模型 ----
// service worker 不允许动态 import()，所以静态导入；正式构建里这个分支和导入会被摇树去掉
if (import.meta.env.MODE === 'development') {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'dev:spike') return;
    void (async () => {
      const result = await probe();
      if (result.hasLanguageModel) result.run = await runCases(2);
      sendResponse(result);
    })();
    return true; // 异步应答
  });
}
