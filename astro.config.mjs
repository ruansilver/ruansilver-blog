import { defineConfig } from 'astro/config';
import markdoc from '@astrojs/markdoc';
import sitemap from '@astrojs/sitemap';
import { TOOL_PAGES } from './src/config/tools.mjs';

const excludedToolPaths = new Set(TOOL_PAGES.filter(tool => tool.noindex).map(tool => tool.path));

// https://astro.build/config
export default defineConfig({
  site: 'https://ruansilver.com',
  output: 'static',
  integrations: [
    markdoc(),
    sitemap({
      filter: (page) => !excludedToolPaths.has(new URL(page).pathname),
    }),
  ],
  prefetch: { prefetchAll: true, defaultStrategy: 'viewport' },
  markdown: {
    shikiConfig: {
      themes: { light: 'github-light', dark: 'github-dark-default' },
      wrap: true,
    },
  },
});
