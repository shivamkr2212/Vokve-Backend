import { startTracing } from './tracing.js';

// Tracing first, the server after: a library is traced only if the hooks
// are in place before it is loaded, and a static import of the server would
// load every library before this line ran.
await startTracing('vokve-api');
await import('./server.js');
