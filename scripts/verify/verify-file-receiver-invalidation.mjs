import { mkdir, writeFile } from 'node:fs/promises';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s131-file-receiver-invalidation/run-${process.pid}`;
await mkdir(out, { recursive: true });
const report = { scenarios: [] };
try {
  for (const action of ['remove', 'stopped', 'replacement', 'dispose']) for (const phase of ['queued', 'ready']) {
    const name = `${action}-${phase}`, directory = `${out}/${name}`;
    await mkdir(directory);
    const result = await verifyFileCatalogBrowser(directory, { receiverInvalidation: { action, phase } });
    await writeFile(`${directory}/report.json`, JSON.stringify(result, null, 2));
    report.scenarios.push({ name, checks: result.checks, cleanup: result.cleanup, port: result.port,
      portClosed: result.portClosed, deliveries: result.deliveries.length, textReceipts: result.textReceipts.length });
  }
} catch (error) { report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  console.log(`Report: ${out}/report.json`);
}
