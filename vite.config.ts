import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
  },
  // 素材原样放在 public/assets 下：规则层的数据文件与 bevy 版同一份，
  // 浏览器与 Node（vitest）都按 assets/data/... 的路径读。
  publicDir: 'public',
});
