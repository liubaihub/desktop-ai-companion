import { defineConfig } from 'vite';

// 渲染层构建:入口 src/renderer/index.html,产物输出到 dist/,供 Electron 通过 app:// 协议加载
export default defineConfig({
  root: 'src/renderer',
  base: './',
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
    target: 'chrome120',
  },
});
