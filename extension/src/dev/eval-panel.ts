// 「命中率评估」面板的 DOM 绑定。逻辑在 eval.ts。
// 直接调所选引擎，不经过 resolve.ts 的自动选择：评估要的是指定引擎自己的成绩。
import { createEngines } from '../ai/engines';
import { ENGINE_LABELS, ENGINE_ORDER, type EngineId } from '../ai/types';
import { evalClassify, evalOrganize, formatReport } from './eval';
import { FIXTURES } from './fixtures';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fxSel = $<HTMLSelectElement>('ev-fixture');
const engSel = $<HTMLSelectElement>('ev-engine');
const modeSel = $<HTMLSelectElement>('ev-mode');
const limitInput = $<HTMLInputElement>('ev-limit');
const costWarn = $('ev-cost');
const startBtn = $<HTMLButtonElement>('ev-start');
const cancelBtn = $<HTMLButtonElement>('ev-cancel');
const copyBtn = $<HTMLButtonElement>('ev-copy');
const status = $('ev-status');
const out = $<HTMLTextAreaElement>('ev-out');

const engines = createEngines();
let controller: AbortController | null = null;

for (const [i, fx] of FIXTURES.entries()) {
  const opt = document.createElement('option');
  opt.value = String(i);
  opt.textContent = `${fx.name}（${fx.bookmarks.length} 条）`;
  fxSel.append(opt);
}

const STATE_TEXT = { ready: '可用', 'needs-setup': '需设置', unavailable: '不可用' } as const;

async function refreshEngines() {
  const keep = engSel.value;
  engSel.replaceChildren();
  for (const id of ENGINE_ORDER) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = `${ENGINE_LABELS[id]}（检测中…）`;
    engSel.append(opt);
    engines[id]
      .availability()
      .then((a) => {
        const reason = a.state === 'ready' ? '' : `：${a.reason}`;
        opt.textContent = `${ENGINE_LABELS[id]}（${STATE_TEXT[a.state]}${reason}）`;
        opt.disabled = a.state === 'unavailable';
      })
      .catch((e) => {
        opt.textContent = `${ENGINE_LABELS[id]}（检测失败：${e instanceof Error ? e.message : String(e)}）`;
        opt.disabled = true;
      });
  }
  if (keep) engSel.value = keep;
}

const showCost = () => {
  costWarn.hidden = engSel.value !== 'cloud';
};
engSel.addEventListener('change', showCost);

function setRunning(running: boolean) {
  startBtn.disabled = running;
  cancelBtn.disabled = !running;
  for (const el of [fxSel, engSel, modeSel, limitInput]) el.disabled = running;
}

startBtn.addEventListener('click', async () => {
  const id = engSel.value as EngineId;
  const engine = engines[id];
  if (!engine) return;
  if (id === 'cloud' && !confirm('「账户积分」会扣除账户里的积分，确定要开始评估吗？')) return;
  const fx = FIXTURES[Number(fxSel.value)];
  const raw = limitInput.value.trim();
  const limit = raw === '' ? undefined : Math.max(1, Math.floor(Number(raw)) || 1);
  controller = new AbortController();
  const options = {
    limit,
    signal: controller.signal,
    onProgress: (done: number, total: number) => {
      status.textContent = `进行中：${done}/${total}`;
    },
  };
  setRunning(true);
  out.value = '';
  status.textContent = '开始…';
  try {
    const report =
      modeSel.value === 'organize'
        ? await evalOrganize(engine, fx, options)
        : await evalClassify(engine, fx, options);
    out.value = `引擎：${ENGINE_LABELS[id]}\n\n${formatReport(report)}`;
    status.textContent = '完成';
  } catch (e) {
    status.textContent = controller.signal.aborted ? '已取消' : `失败：${e instanceof Error ? e.message : String(e)}`;
  } finally {
    controller = null;
    setRunning(false);
    void refreshEngines();
  }
});

cancelBtn.addEventListener('click', () => controller?.abort());
copyBtn.addEventListener('click', async () => {
  await navigator.clipboard.writeText(out.value);
  status.textContent = '已复制';
});

cancelBtn.disabled = true;
showCost();
void refreshEngines();
