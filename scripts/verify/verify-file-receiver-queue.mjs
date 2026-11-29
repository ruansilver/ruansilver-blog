import { mkdir, writeFile } from 'node:fs/promises';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s130-file-receiver-queue/run-${process.pid}`;
await mkdir(out, { recursive: true });
try {
  const report = await verifyFileCatalogBrowser(out, { receiverQueue: true });
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
} catch (error) { process.exitCode = 1; console.error(error); }
finally { console.log(`Report: ${out}/native-report.json`); }
