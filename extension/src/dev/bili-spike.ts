// Bilibili 只读摸底。报告里不放 mid、用户名、cookie；mid 只在内存里用来调接口。
import { BiliError, createBiliClient, isTestFolder } from '../bilibili/api';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($('bili-status').textContent = text);

function describeError(e: unknown): string {
  if (e instanceof BiliError) return `${e.message}（code=${e.code ?? '无'}，status=${e.status ?? '无'}）`;
  return e instanceof Error ? e.message : String(e);
}

async function collect(lines: string[], flush: () => void): Promise<void> {
  const client = createBiliClient();
  try {
    const nav = await client.nav();
    if (!nav.isLogin || nav.mid === undefined) {
      lines.push('未登录 Bilibili（或没有拿到登录信息），已停止。请先在这个 profile 里登录测试账号。');
      return;
    }
    lines.push('登录状态：已登录');
    flush();

    const folders = await client.listFolders(nav.mid);
    lines.push('', `收藏夹（${folders.length} 个）：`);
    for (const f of folders) {
      lines.push(
        `- ${f.title} | ${f.mediaCount} 条 | ${f.isDefault ? '默认收藏夹' : '非默认'} | ${isTestFolder(f.title) ? '带 [test]' : '不带 [test]'}`,
      );
    }
    flush();

    const targets = folders.filter((f) => isTestFolder(f.title));
    if (targets.length === 0) {
      lines.push('', '没有名字带 [test] 的收藏夹，未读取任何收藏内容');
      return;
    }
    for (const f of targets) {
      lines.push('', `[test] 收藏夹「${f.title}」第 1 页：`);
      try {
        const { items, hasMore } = await client.listItems(f.id, 1);
        for (const it of items) {
          lines.push(`- ${it.title} | type=${it.type} | bvid=${it.bvid ?? '无'} | ${it.invalid ? '已失效' : '有效'}`);
        }
        lines.push(`共 ${items.length} 条，hasMore=${hasMore}`);
      } catch (e) {
        lines.push(`读取出错：${describeError(e)}`);
      }
      flush();
    }
  } catch (e) {
    lines.push(`出错：${describeError(e)}`);
  }
}

$('bili-run').addEventListener('click', () => {
  const btn = $<HTMLButtonElement>('bili-run');
  // 必须在用户手势内同步发起，前面不能有 await
  const granted = chrome.permissions.request({ origins: ['https://api.bilibili.com/*'] });
  btn.disabled = true;
  const lines = [`Bilibili 摸底（只读）`, `日期：${new Date().toISOString()}`, `UA：${navigator.userAgent}`, ''];
  const flush = () => ($<HTMLTextAreaElement>('bili-out').value = lines.join('\n'));
  flush();
  status('请求权限…');
  void (async () => {
    try {
      if (!(await granted)) {
        lines.push('用户拒绝了访问 api.bilibili.com 的权限，已停止。');
        return;
      }
      status('读取中…');
      await collect(lines, flush);
    } catch (e) {
      lines.push(`出错：${describeError(e)}`);
    } finally {
      flush();
      status('完成。点「复制结果」，把内容贴给 Claude。');
      btn.disabled = false;
    }
  })();
});

$('bili-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($<HTMLTextAreaElement>('bili-out').value);
  status('已复制');
});
