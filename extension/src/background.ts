import { api, getToken } from './api';
import { adoptSuggestion, extractFolderTree, type Suggestion } from './bookmarks';

interface PendingSuggestion {
  bookmarkId: string;
  bookmarkTitle: string;
  suggestion: Suggestion;
}

// 收藏时实时推荐分类：通知形式展示，「采纳」按钮一键移动
chrome.bookmarks.onCreated.addListener(async (id, bookmark) => {
  if (!bookmark.url) return; // 新建文件夹，忽略
  if (!(await getToken())) return; // 未登录不打扰

  try {
    const tree = await chrome.bookmarks.getTree();
    const suggestion = await api<Suggestion>('/classify', {
      title: bookmark.title,
      url: bookmark.url,
      folderTree: extractFolderTree(tree),
    });
    // 已经在建议的文件夹里就不打扰了
    if (suggestion.folderId && suggestion.folderId === bookmark.parentId) return;

    const target = suggestion.newFolderName
      ? `新文件夹「${suggestion.newFolderName}」`
      : `「${await folderPath(suggestion.folderId!)}」`;

    const pending: PendingSuggestion = { bookmarkId: id, bookmarkTitle: bookmark.title, suggestion };
    await chrome.storage.session.set({ [`pending:${id}`]: pending, lastSuggestion: pending });

    chrome.notifications.create(`suggest:${id}`, {
      type: 'basic',
      iconUrl: 'icon128.png',
      title: 'Smart Bookmarks 分类建议',
      message: `「${bookmark.title}」建议归入 ${target}`,
      contextMessage: suggestion.reason,
      buttons: [{ title: '采纳' }],
    });
  } catch (err) {
    // 后端不可用/余额不足时静默降级：不打扰用户的正常收藏动作
    console.warn('[smart-bookmarks] classify error', err);
  }
});

chrome.notifications.onButtonClicked.addListener(async (notificationId) => {
  if (!notificationId.startsWith('suggest:')) return;
  const bookmarkId = notificationId.slice('suggest:'.length);
  const { [`pending:${bookmarkId}`]: pending } = (await chrome.storage.session.get(`pending:${bookmarkId}`)) as {
    [key: string]: PendingSuggestion | undefined;
  };
  if (!pending) return;

  try {
    await adoptSuggestion(bookmarkId, pending.suggestion);
    chrome.notifications.clear(notificationId);
  } catch (err) {
    console.warn('[smart-bookmarks] adopt error', err);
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
