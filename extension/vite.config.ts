import { defineConfig } from 'vite';

// MV3 约束：service worker 必须是稳定文件名的独立入口，所以关掉 hash。
// manifest.json 和图标放 public/，vite 原样拷贝到 dist/。
// 开发流程：`npm run dev:ext`（build --watch --mode development）→ `npm run dev:chrome` 里加载 dist/ 目录。
// dev.html（调试页）只在 development 模式下打包，正式构建里不存在。
export default defineConfig(({ mode }) => ({
  build: {
    outDir: 'dist',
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
