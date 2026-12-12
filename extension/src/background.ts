import type { Suggestion } from '@sb/shared';
import { createEngines } from './ai/engines';
import { classifyWith, NoEngineError } from './ai/resolve';
import { getSettings } from './ai/settings';
import type { EngineId } from './ai/types';
import { adoptSuggestion, extractFolderTree } from './bookmarks';
import { probe, runCases } from './dev/spike-core';

export interface PendingSuggestion {
  bookmarkId: string;
  bookmarkTitle: string;
  suggestion: Suggestion;
  /** 这条建议是哪个引擎给的，界面上要标明 */
  engineId: EngineId;
  /** 目标的可读描述，popup 直接显示 */
  target: string;
}

const engines = createEngines();

// 收藏时实时推荐分类：通知形式展示，「采纳」按钮一键移动。
// 不要求登录：按 本地模型 → 自己的 Key → 账户积分 取第一个可用的引擎
// 导入书签时 onCreated 会被连续触发几百次，不能每条都去调模型。
// 标记存在 session storage 里：service worker 可能在导入过程中被回收重启
const IMPORTING_KEY = 'importing';
chrome.bookmarks.onImportBegan.addListener(() => void chrome.storage.session.set({ [IMPORTING_KEY]: true }));
chrome.bookmarks.onImportEnded.addListener(() => void chrome.storage.session.remove(IMPORTING_KEY));

chrome.bookmarks.onCreated.addListener(async (id, bookmark) => {
  if (!bookmark.url) return; // 新建文件夹，忽略
  if ((await chrome.storage.session.get(IMPORTING_KEY))[IMPORTING_KEY]) return;

  try {
    const tree = await chrome.bookmarks.getTree();
    // 自动推荐没有逐次确认，所以默认不用积分档；用户在设置页明确打开后才用，并在通知里标明扣费
    const { autoClassifyWithCredits } = await getSettings();
    const { value: suggestion, engineId } = await classifyWith(
      engines,
      { title: bookmark.title, url: bookmark.url, folderTree: extractFolderTree(tree) },
      undefined,
      autoClassifyWithCredits ? undefined : ['cloud'],
    );
    if (!suggestion.folderId && !suggestion.newFolderName) return; // 模型没给出可用的目标
    // 已经在建议的文件夹里就不打扰了
    if (suggestion.folderId && suggestion.folderId === bookmark.parentId) return;

    const target = suggestion.newFolderName
      ? `新文件夹「${suggestion.newFolderName}」`
      : `「${await folderPath(suggestion.folderId!)}」`;

    const pending: PendingSuggestion = { bookmarkId: id, bookmarkTitle: bookmark.title, suggestion, engineId, target };
    await chrome.storage.session.set({ [`pending:${id}`]: pending, lastSuggestion: pending });

    chrome.notifications.create(`suggest:${id}`, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'Smart Bookmarks 分类建议',
      message: `「${bookmark.title}」建议归入 ${target}${engineId === 'cloud' ? '（本次推荐已扣 1 积分）' : ''}`,
      contextMessage: suggestion.reason,
      buttons: [{ title: '采纳' }],
    });
  } catch (err) {
    // 没有可用引擎是正常状态（用户还没设置），不打扰；其他错误也静默降级，不影响正常收藏
    if (!(err instanceof NoEngineError)) console.warn('[smart-bookmarks] classify error', err);
  }
});

chrome.notifications.onButtonClicked.addListener(async (notificationId) => {
  if (!notificationId.startsWith('suggest:')) return;
  const bookmarkId = notificationId.slice('suggest:'.length);
  const { [`pending:${bookmarkId}`]: pending } = (await chrome.storage.session.get(`pending:${bookmarkId}`)) as {
    [key: string]: PendingSuggestion | undefined;
  };
  if (!pending) return;

  chrome.notifications.clear(notificationId);
  try {
    await adoptSuggestion(bookmarkId, pending.suggestion);
    await chrome.storage.session.remove([`pending:${bookmarkId}`, 'lastSuggestion']);
  } catch (err) {
    // 目标文件夹或书签在这期间被删了等情况：要让用户知道没有移动成功
    chrome.notifications.create(`suggest-failed:${bookmarkId}`, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'Smart Bookmarks',
      message: `没能移动「${pending.bookmarkTitle}」：${err instanceof Error ? err.message : String(err)}`,
    });
  }
});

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
