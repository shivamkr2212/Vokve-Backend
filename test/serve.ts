import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';

/**
 * The app on a port of its own, for supertest.
 *
 * Handed a bare app, supertest opens a new port for every request, on every
 * address at once — and macOS will give it one that another program already
 * holds on 127.0.0.1. The request then goes to that program: a few tests in
 * each run failed at random with somebody else's 404 or 401. Asked for on
 * 127.0.0.1 itself, a port is never shared.
 */
export async function serve(app: RequestListener): Promise<Server> {
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  // Never what keeps a finished test file running.
  server.unref();
  return server;
}
