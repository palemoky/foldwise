import { EngineError } from './ai/errors';
import { createLocalEngine, localModelStatus } from './ai/local';
import type { LocalModelStatus } from './ai/local';

const engine = createLocalEngine();
const root = document.getElementById('local-model')!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const note = el('div', 'note');
for (const line of [
  '模型运行在这台电脑上，书签数据不出设备，也不需要 API Key。没有填 API Key 时用它兜底。',
  '需要约 22 GB 空闲磁盘空间，以及 16 GB 以上内存或 4 GB 以上显存。',
  '官方目前不支持中文，中文书签的整理效果可能不如其他引擎。',
]) {
  note.append(el('div', '', line));
}
const status = el('div', 'muted');
const button = el('button', '', '下载模型');
button.type = 'button';
const actions = el('div', 'actions');
actions.append(button);
const msg = el('div', 'msg');
root.append(note, status, actions, msg);

let downloading = false;

function say(text: string, kind: 'ok' | 'err' | '' = '') {
  msg.textContent = text;
  msg.className = `msg ${kind}`;
}

function showProgress(fraction: number) {
  status.textContent = `状态：下载中 ${Math.round(fraction * 100)}%`;
}

async function refresh() {
  if (downloading) return;
  const raw: LocalModelStatus = await localModelStatus();
  const availability = await engine.availability();
  if (raw === 'downloading') status.textContent = '状态：下载中';
  else if (availability.state === 'ready') status.textContent = '状态：可用';
  else if (availability.state === 'needs-setup') status.textContent = '状态：需要下载模型';
  else status.textContent = `状态：不可用（${availability.reason}）`;
  // 正在别处下载时也显示按钮：再点一次会接上同一个下载并显示进度
  actions.hidden = raw !== 'downloadable' && raw !== 'downloading';
  button.textContent = raw === 'downloading' ? '查看下载进度' : '下载模型';
}

button.addEventListener('click', () => {
  // prepare 必须在点击处理函数里同步发起，先 await 别的会丢掉用户手势
  const pending = engine.prepare(showProgress);
  downloading = true;
  button.disabled = true;
  say('');
  showProgress(0);
  pending
    .then(() => say('模型已就绪', 'ok'))
    .catch((e: unknown) => say(e instanceof EngineError ? e.message : '模型下载失败', 'err'))
    .finally(() => {
      downloading = false;
      button.disabled = false;
      void refresh();
    });
});

void refresh();
