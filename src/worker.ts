import { startTracing } from './tracing.js';

// As `index.ts`: tracing before anything it is to trace is loaded.
await startTracing('vokve-worker');
await import('./workerMain.js');
