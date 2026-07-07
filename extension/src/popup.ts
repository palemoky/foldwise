import { countBookmarks, extractFolderTree, type Suggestion } from './bookmarks';

function countFolders(tree: ReturnType<typeof extractFolderTree>): number {
  return tree.reduce((n, f) => n + 1 + countFolders(f.children ?? []), 0);
}

async function main() {
  const tree = await chrome.bookmarks.getTree();
  const bookmarks = countBookmarks(tree);
  const folders = countFolders(extractFolderTree(tree));
  document.getElementById('stats')!.textContent = `共 ${bookmarks} 条书签，${folders} 个文件夹`;

  const { lastSuggestion } = (await chrome.storage.session.get('lastSuggestion')) as {
    lastSuggestion?: { bookmark: { title: string }; suggestion: Suggestion };
  };
  if (lastSuggestion) {
    const { bookmark, suggestion } = lastSuggestion;
    const target = suggestion.newFolderName
      ? `新建文件夹「${suggestion.newFolderName}」`
      : `文件夹 #${suggestion.folderId}`;
    const el = document.getElementById('suggestion')!;
    el.className = 'suggestion';
    el.textContent = `「${bookmark.title}」建议归入 ${target}${suggestion.reason ? `：${suggestion.reason}` : ''}`;
  }
}

void main();
