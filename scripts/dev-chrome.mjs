#!/usr/bin/env node
// 用隔离的 profile 启动 Chrome，调试时不碰日常使用的收藏夹。
// profile 放在仓库内的 .dev/chrome-profile（已 gitignore），删掉这个目录就回到全新状态。
// 新版 Chrome 不再支持 --load-extension，首次需要在 chrome://extensions 里手动「加载已解压的扩展程序」，
// 选 extension/dist；之后这个 profile 会一直记住。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profileDir = resolve(root, '.dev/chrome-profile');
const distDir = resolve(root, 'extension/dist');

const candidates = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);
const bin = candidates.find((p) => existsSync(p));
if (!bin) {
  console.error('找不到 Chrome。用 CHROME_BIN=/path/to/chrome 指定可执行文件。');
  process.exit(1);
}

const firstRun = !existsSync(profileDir);
mkdirSync(profileDir, { recursive: true });

const child = spawn(
  bin,
  [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', 'chrome://extensions'],
  { detached: true, stdio: 'ignore' },
);
child.unref();

console.log(`浏览器：${bin}`);
console.log(`profile：${profileDir}`);
if (!existsSync(distDir)) console.log('提示：extension/dist 还不存在，先运行 npm run dev:ext 或 npm run build:dev');
if (firstRun) {
  console.log('\n首次使用：在打开的 chrome://extensions 页面');
  console.log('  1. 打开右上角「开发者模式」');
  console.log(`  2. 点「加载已解压的扩展程序」，选择 ${distDir}`);
}
