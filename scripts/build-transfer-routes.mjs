import { writeFile, access } from 'node:fs/promises';

// Astro still emits a static site. Only these API paths invoke Pages Functions.
await access(new URL('../dist/404.html', import.meta.url));
await writeFile(new URL('../dist/_routes.json', import.meta.url), `${JSON.stringify({
  version: 1, include: ['/api/transfer', '/api/transfer/*'], exclude: [],
}, null, 2)}\n`);
