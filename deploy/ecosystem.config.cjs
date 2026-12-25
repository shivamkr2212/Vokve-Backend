/**
 * How PM2 runs the API and its worker on one machine (deploy/README.md
 * says what to check before raising `instances`).
 *
 *   API_INSTANCES=2 pm2 start deploy/ecosystem.config.cjs
 *
 * The API holds nothing between requests that another process needs, so any
 * number can run. In cluster mode PM2 shares the port between them, and a
 * reload replaces them one at a time.
 */
const path = require('node:path');
const cwd = path.resolve(__dirname, '..');

module.exports = {
  apps: [
    {
      name: 'vokve-api-3003',
      cwd,
      script: 'dist/index.js',
      exec_mode: 'cluster',
      instances: Number(process.env.API_INSTANCES || 1),
      // The old process goes only once the new one says it is listening, and
      // then has time to finish the requests it has (12 s in `server.ts`).
      wait_ready: true,
      listen_timeout: 30_000,
      kill_timeout: 15_000,
      max_memory_restart: '900M',
      env: { NODE_ENV: 'production', PORT: 3003 },
    },
    {
      name: 'vokve-worker',
      cwd,
      script: 'dist/worker.js',
      // One is enough, and more is safe: every job takes a lock.
      instances: 1,
      exec_mode: 'fork',
      kill_timeout: 60_000,
      env: { NODE_ENV: 'production' },
    },
  ],
};
