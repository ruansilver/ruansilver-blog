import { defineConfig } from 'astro/config';
import markdoc from '@astrojs/markdoc';
import sitemap from '@astrojs/sitemap';

const immersiveToolPaths = new Set(['/clock/', '/focus/', '/transfer/']);

// https://astro.build/config
export default defineConfig({
  site: 'https://ruansilver.com',
  output: 'static',
  integrations: [
    markdoc(),
    sitemap({
      filter: (page) => !immersiveToolPaths.has(new URL(page).pathname),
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
