import { defineConfig } from 'vite';

// MV3 约束：service worker 必须是稳定文件名的独立入口，所以关掉 hash。
// manifest.json 和图标放 public/，vite 原样拷贝到 dist/。
// 开发流程：`npm run dev`（build --watch）→ chrome://extensions 加载 dist/ 目录。
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        background: 'src/background.ts',
        popup: 'popup.html',
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
  },
});
