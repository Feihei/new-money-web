import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    // 5173 是与本机另一个项目的共用默认口，撞了会静默换号；钉死一个自己的口。
    port: 5199,
    strictPort: true,
  },
  // 素材原样放在 public/assets 下：规则层的数据文件与 bevy 版同一份，
  // 浏览器与 Node（vitest）都按 assets/data/... 的路径读。
  publicDir: 'public',
});
