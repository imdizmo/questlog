// Entry point of the server, and of its worker threads: a thread started with `wikiExport` work writes one game
// data export (server/wikiExport.ts) instead of starting a server. One file, so the bundle stays one file too.
import { isMainThread, workerData } from 'node:worker_threads';

if (!isMainThread && workerData?.wikiExport) (await import('./wikiExport')).runExportWorker(workerData.wikiExport);
else await import('./serve');
