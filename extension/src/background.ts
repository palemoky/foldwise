import { API_BASE } from './config';
import { extractFolderTree, type Suggestion } from './bookmarks';

// M1：收藏时实时推荐分类。当前版本先把建议存到 storage，popup 里展示；
// 后续换成收藏气泡旁的建议 UI + 一键采纳（chrome.bookmarks.move）。
chrome.bookmarks.onCreated.addListener(async (_id, bookmark) => {
  if (!bookmark.url) return; // 新建文件夹，忽略

  try {
    const tree = await chrome.bookmarks.getTree();
    const res = await fetch(`${API_BASE}/classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: bookmark.title,
        url: bookmark.url,
        folderTree: extractFolderTree(tree),
      }),
    });
    if (!res.ok) throw new Error(`classify failed: ${res.status}`);
    const suggestion = (await res.json()) as Suggestion;
    await chrome.storage.session.set({ lastSuggestion: { bookmark, suggestion } });
    console.log('[smart-bookmarks] suggestion', suggestion);
  } catch (err) {
    // 后端不可用时静默降级：不打扰用户的正常收藏动作
    console.warn('[smart-bookmarks] classify error', err);
  }
});
