import { mkdir, writeFile } from 'node:fs/promises';
import { verifyFileCatalogBrowser } from './file-catalog-browser.mjs';

const out = `output/v24-s045-file-receiver-cleanup/run-${process.pid}`;
await mkdir(out, { recursive: true });
const report = { scenarios: [] };
try {
  for (const stage of ['opening', 'write', 'abort', 'unhanded']) for (const failAbort of [false, true]) {
    const name = `${stage}-${failAbort ? 'failed' : 'released'}`, directory = `${out}/${name}`;
    await mkdir(directory);
    const result = await verifyFileCatalogBrowser(directory, { receiverCleanup: { stage, failAbort } });
    await writeFile(`${directory}/report.json`, JSON.stringify(result, null, 2));
    report.scenarios.push({ name, checks: result.checks, cleanup: result.cleanup, port: result.port,
      portClosed: result.portClosed, expectedCleanupFailure: result.expectedCleanupFailure });
  }
} catch (error) { report.error = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error); }
finally {
  await writeFile(`${out}/report.json`, JSON.stringify(report, null, 2));
  console.log(`Report: ${out}/report.json`);
}
