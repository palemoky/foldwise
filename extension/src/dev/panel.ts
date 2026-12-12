// 「测试书签」面板的 DOM 绑定。数据与逻辑都在 fixtures.ts。
import { clearAll, countBookmarks, exportTree, firstDiff, FIXTURES, seedFixture } from './fixtures';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const select = $<HTMLSelectElement>('fx-select');
const desc = $('fx-desc');
const status = $('fx-status');
const out = $<HTMLTextAreaElement>('fx-out');
const buttons = ['fx-seed', 'fx-clear', 'fx-export', 'fx-compare'].map((id) => $<HTMLButtonElement>(id));

const CONFIRM_KEY = 'devProfileConfirmed';
let lastExport: string | null = null;

for (const [i, fx] of FIXTURES.entries()) {
  const opt = document.createElement('option');
  opt.value = String(i);
  opt.textContent = `${fx.name}（${fx.bookmarks.length} 条）`;
  select.append(opt);
}
const showDesc = () => {
  desc.textContent = FIXTURES[Number(select.value)].description;
};
select.addEventListener('change', showDesc);
showDesc();

const setStatus = (s: string) => {
  status.textContent = s;
};

/** 删书签之前的闸：同一个 profile 只需确认一次 */
async function ensureConfirmed(): Promise<boolean> {
  const stored = await chrome.storage.local.get(CONFIRM_KEY);
  if (stored[CONFIRM_KEY]) return true;
  const n = await countBookmarks();
  const ok = confirm(
    `这会删除当前 Chrome profile 里的全部书签（当前共 ${n} 条），只应在 npm run dev:chrome 启动的隔离 profile 里使用。\n\n确定要继续吗？`,
  );
  if (!ok) return false;
  await chrome.storage.local.set({ [CONFIRM_KEY]: true });
  return true;
}

async function run(label: string, fn: () => Promise<void>, needConfirm: boolean) {
  for (const b of buttons) b.disabled = true;
  try {
    if (needConfirm && !(await ensureConfirmed())) {
      setStatus('已取消');
      return;
    }
    await fn();
  } catch (e) {
    setStatus(`${label}失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

$('fx-seed').addEventListener('click', () =>
  run('灌入', async () => {
    const fx = FIXTURES[Number(select.value)];
    setStatus('清空中…');
    await seedFixture(fx, (done, total) => {
      if (done === total || done % 10 === 0) setStatus(`灌入中 ${done} / ${total}`);
    });
    setStatus(`已灌入 ${fx.name}：${fx.bookmarks.length} 条书签，共 ${await countBookmarks()} 条`);
  }, true),
);

$('fx-clear').addEventListener('click', () =>
  run('清空', async () => {
    const n = await clearAll();
    setStatus(`已清空（删除 ${n} 个顶层子节点）`);
  }, true),
);

$('fx-export').addEventListener('click', () =>
  run('导出', async () => {
    out.value = await exportTree();
    lastExport = out.value;
    setStatus(`已导出，共 ${await countBookmarks()} 条书签`);
  }, false),
);

$('fx-compare').addEventListener('click', () =>
  run('比较', async () => {
    if (lastExport === null) {
      setStatus('还没有上一次导出，请先点「导出当前书签树」');
      return;
    }
    const now = await exportTree();
    const diff = firstDiff(lastExport, now);
    out.value = now;
    setStatus(diff === null ? '与上次导出完全一致' : `与上次导出不同，第一处：${diff}`);
  }, false),
);

$('fx-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(out.value);
  setStatus('已复制');
});

countBookmarks().then((n) => setStatus(`当前共 ${n} 条书签`));
