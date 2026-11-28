import { mkdir, writeFile } from 'node:fs/promises';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s037-file-owner/run-${process.pid}`;
await mkdir(out, { recursive: true });
try {
  const report = await verifyFileCatalogBrowser(out, { ownerReplacement: true });
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
} finally { console.log(`Report: ${out}/native-report.json`); }
