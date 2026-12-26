import { logger } from './logger.js';

/**
 * Work a request starts and does not wait for — an email about an order
 * that is already placed. Kept count of, so that a stopping process waits
 * for it (`server.ts`) and a test can too.
 *
 * Only for work something else will finish if the process dies: nothing
 * here is retried.
 */
const running = new Set<Promise<void>>();

/** Runs `work` on its own. A throw is logged under `name`, never raised. */
export function runInBackground(name: string, work: () => Promise<unknown>): void {
  const run: Promise<void> = work()
    .then(() => undefined, err => logger.error({ err }, `${name}.failed`))
    .finally(() => running.delete(run));
  running.add(run);
}

/** Resolves once everything started so far has ended. */
export async function backgroundSettled(): Promise<void> {
  while (running.size > 0) await Promise.all([...running]);
}
