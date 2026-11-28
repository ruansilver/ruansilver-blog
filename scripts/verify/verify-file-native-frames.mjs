import { mkdir, writeFile } from 'node:fs/promises';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s040-file-native-frames/run-${process.pid}`;
await mkdir(out, { recursive: true });
try {
  const report = await verifyFileCatalogBrowser(out, { nativeFrames: true });
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
} finally { console.log(`Report: ${out}/native-report.json`); }
