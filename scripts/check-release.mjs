// 检查正式构建 extension/dist-release：没有混进调试代码和测试书签，manifest 没有多出来的权限。
// 用法：npm run build && node scripts/check-release.mjs [目录] [--tag v0.1.0]
// 给了 --tag 时还会检查 tag 和 manifest 的版本号一致（发版用）。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values, positionals } = parseArgs({
  options: { tag: { type: 'string' } },
  allowPositionals: true,
});
const DIST = positionals[0] ?? join(ROOT, 'extension', 'dist-release');

// 加权限会影响商店审核，也会让已安装的用户重新授权。确实要加时，同时改这里。
const ALLOWED = {
  permissions: ['bookmarks', 'storage', 'notifications'],
  host_permissions: [],
};

if (!existsSync(join(DIST, 'manifest.json'))) {
  console.error(`找不到 ${join(DIST, 'manifest.json')}，先跑 npm run build`);
  process.exit(1);
}

const errors = [];

const files = readdirSync(DIST, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name));

const fixturesDir = join(ROOT, 'fixtures');
const fixtureTitles = readdirSync(fixturesDir)
  .filter((f) => f.endsWith('.json'))
  .flatMap((f) => JSON.parse(readFileSync(join(fixturesDir, f), 'utf8')).bookmarks)
  .map((b) => b.title)
  .filter((t) => t.length >= 8); // 太短的标题可能碰巧出现在正常文案里
if (fixtureTitles.length === 0) errors.push('没有从 fixtures/ 里读到书签标题，这项检查失效了');

for (const file of files) {
  const name = relative(DIST, file);
  if (/^dev\.(html|js)$/.test(name)) errors.push(`${name}：调试页不应该出现在正式构建里`);
  if (!/\.(js|html|json|css)$/.test(name)) continue;
  const text = readFileSync(file, 'utf8');
  if (text.includes('dev:spike')) errors.push(`${name}：含有调试代码 dev:spike`);
  const leaked = fixtureTitles.find((t) => text.includes(t));
  if (leaked) errors.push(`${name}：含有测试书签「${leaked}」`);
}

const manifest = JSON.parse(readFileSync(join(DIST, 'manifest.json'), 'utf8'));
for (const [key, allowed] of Object.entries(ALLOWED)) {
  const extra = (manifest[key] ?? []).filter((p) => !allowed.includes(p));
  if (extra.length) errors.push(`manifest.json：${key} 多了 ${extra.join(', ')}`);
}
if (values.tag !== undefined && values.tag !== `v${manifest.version}`) {
  errors.push(`tag ${values.tag} 和 manifest.json 的版本 ${manifest.version} 不一致`);
}

if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join('\n'));
  process.exit(1);
}
console.log(`✓ 正式构建检查通过（${files.length} 个文件，版本 ${manifest.version}）`);
