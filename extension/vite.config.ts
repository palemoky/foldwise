import { defineConfig } from 'vite';

// MV3 约束：service worker 必须是稳定文件名的独立入口，所以关掉 hash。
// manifest.json 和图标放 public/，vite 原样拷贝到 dist/。
// 开发流程：`npm run dev:ext`（build --watch --mode development）→ `npm run dev:chrome` 里加载 dist/ 目录。
// dev.html（调试页）只在 development 模式下打包，正式构建里不存在。
// 两种构建输出到不同目录：调试 profile 加载的是 dist/，正式构建写到 dist-release/。
// 否则跑一次 `npm run build` 就会把调试 profile 里的插件换成正式构建，B 站整理的 [test] 限制（红线 7）随之失效。
export default defineConfig(({ mode }) => ({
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
