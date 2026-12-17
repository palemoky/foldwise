import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * 调试构建换成橙色图标，名字和页面标题加 [DEV]，这样能和正式构建同时装在一个 profile 里而不混淆。
 * 只改输出目录里的文件，public/ 和正式构建不受影响。
 */
function markDevBuild(): Plugin {
  const icons = resolve(import.meta.dirname, 'dev-icons');
  const out = resolve(import.meta.dirname, 'dist');
  return {
    name: 'mark-dev-build',
    transformIndexHtml: (html) => html.replace('<title>', '<title>[DEV] '),
    writeBundle() {
      for (const f of readdirSync(icons)) copyFileSync(resolve(icons, f), resolve(out, f));
      const path = resolve(out, 'manifest.json');
      const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, 'public/manifest.json'), 'utf8'));
      manifest.name = '[DEV] Smart Bookmarks';
      manifest.action.default_title = manifest.name;
      writeFileSync(path, JSON.stringify(manifest, null, 2));
    },
  };
}

// MV3 约束：service worker 必须是稳定文件名的独立入口，所以关掉 hash。
// manifest.json 和图标放 public/，vite 原样拷贝到 dist/。
// 开发流程：`npm run dev:ext`（build --watch --mode development）→ `npm run dev:chrome` 里加载 dist/ 目录。
// dev.html（调试页）只在 development 模式下打包，正式构建里不存在。
// 两种构建输出到不同目录：调试 profile 加载的是 dist/，正式构建写到 dist-release/。
// 否则跑一次 `npm run build` 就会把调试 profile 里的插件换成正式构建，B 站整理的 [test] 限制（红线 7）随之失效。
export default defineConfig(({ mode }) => ({
  plugins: mode === 'development' ? [markDevBuild()] : [],
  build: {
    outDir: mode === 'development' ? 'dist' : 'dist-release',
    emptyOutDir: true,
    minify: mode !== 'development',
    rollupOptions: {
      input: {
        background: 'src/background.ts',
        popup: 'popup.html',
        app: 'app.html',
        options: 'options.html',
        ...(mode === 'development' ? { dev: 'dev.html' } : {}),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
  },
}));
