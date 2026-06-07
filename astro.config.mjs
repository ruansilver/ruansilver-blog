import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import markdoc from '@astrojs/markdoc';
import sitemap from '@astrojs/sitemap';
import react from '@astrojs/react';
import keystatic from '@keystatic/astro';

// Keystatic 后台只在本地开发启用（dev 下 /keystatic 可视化编辑）；
// 生产静态构建保持纯静态。部署时切到 GitHub 模式 + 适配器即可上线后台。
const isBuild = process.argv.includes('build');

// https://astro.build/config
export default defineConfig({
  site: 'https://ruansilver.com',
  integrations: [markdoc(), mdx(), sitemap(), ...(isBuild ? [] : [react(), keystatic()])],
  prefetch: { prefetchAll: true, defaultStrategy: 'viewport' },
  markdown: {
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark-default' },
      wrap: true,
    },
  },
  vite: {
    // 仅排除 @keystatic/astro（它含 virtual:keystatic-config 导入，会卡住 esbuild 扫描）；
    // @keystatic/core 仍正常预打包，保证后台 UI 客户端正确加载。
    optimizeDeps: { exclude: ['@keystatic/astro'] },
  },
});
