import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import markdoc from '@astrojs/markdoc';
import sitemap from '@astrojs/sitemap';
import react from '@astrojs/react';
import keystatic from '@keystatic/astro';
import cloudflare from '@astrojs/cloudflare';

// 适配器只在构建时启用：本地 dev 保持纯 Node + Keystatic 本地模式（文件系统可用，/keystatic 可直接改文件）；
// 构建 / 线上用 Cloudflare 适配器，让 /keystatic 后台以函数运行（GitHub 登录模式）。
const isBuild = process.argv.includes('build');

// https://astro.build/config
export default defineConfig({
  site: 'https://ruansilver.com',
  output: 'static',
  ...(isBuild
    ? {
        adapter: cloudflare({
          imageService: 'compile',
          // Pagefind 在 `astro build` 之后才写入 dist/pagefind/*，适配器生成 _routes.json 时看不到它们；
          // 默认 include:["/*"] 会把这些路径路由到 SSR 函数 → 线上 404。显式排除，让 /pagefind/* 走静态 CDN。
          routes: { extend: { exclude: [{ pattern: '/pagefind/*' }] } },
        }),
      }
    : {}),
  integrations: [markdoc(), mdx(), sitemap(), react(), keystatic()],
  prefetch: { prefetchAll: true, defaultStrategy: 'viewport' },
  markdown: {
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark-default' },
      wrap: true,
    },
  },
  vite: {
    optimizeDeps: { exclude: ['@keystatic/astro'] },
    // React 19 的 react-dom/server 依赖 MessageChannel，Cloudflare workerd 没有它 →
    // 构建时改用 edge 版（基于 Web Streams，无 MessageChannel）。
    resolve: isBuild ? { alias: { 'react-dom/server': 'react-dom/server.edge' } } : {},
    // GitHub App slug 不是机密，直接编译进客户端（省去在面板配构建期变量）。
    define: { 'import.meta.env.PUBLIC_KEYSTATIC_GITHUB_APP_SLUG': JSON.stringify('ruansilver') },
  },
});
