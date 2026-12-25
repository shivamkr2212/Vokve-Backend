# Running the API in production

## Deploying

A push to `main` runs the tests, then `deploy/deploy.sh` on the server. The
script builds beside the running version, reloads, and asks `/v1/health` until
it has had three good answers in a row. If the build fails or the health check
does not pass in about 40 seconds, it rebuilds the previous commit, reloads it,
and fails the workflow.

By hand, on the server: `deploy/deploy.sh <commit>`.

**Code goes back; data does not.** One commit cannot be rolled back past
freely: the one that brought Argon2id (D-153). A member who has signed in since
has an Argon2 hash the older code cannot read, and would have to reset their
password. If you must go back past it, keep `src/lib/passwords.ts`.

## More than one process

The API keeps nothing in memory that another process needs. Sign-in codes,
sessions, idempotency keys and web sessions are in MongoDB; rate limits and
spent tokens are in Redis; jobs run in the worker. What is per process is
either a few seconds' cache or deliberately local (RULES R28, Z3, D13).

To go from one process to two on the same machine, once:

```sh
pm2 delete vokve-api-3003 vokve-worker      # a few seconds down
API_INSTANCES=2 pm2 start deploy/ecosystem.config.cjs
pm2 save
```

After that every deploy reloads one process at a time, with no gap.

Check first:

- **Cores and memory.** One process per core, leaving one for nginx and the
  builds. The two websites are built on this machine as well.
- **MongoDB connections.** Each process may open 100. Atlas's limit depends on
  the cluster: 500 on M0–M5, 1,500 on M10, 3,000 on M20 and M30.
- **`REDIS_URL` is set.** Without it each process counts rate limits alone.

## More than one machine

1. Put a load balancer in front: an AWS Application Load Balancer with health
   check `GET /v1/health`, or the `upstream` in `deploy/nginx/vokve.conf`.
2. Set `TRUST_PROXY_HOPS` to the number of proxies in front of Node: 2 for a
   load balancer and nginx. Too low, and all members share one rate limit; too
   high, and a caller can choose their own address.
3. Every machine needs the same `.env`. The worker can run on one of them.
4. The deploy workflow has one host in it. Each machine needs its own step.

## Backups

The `database-backup` job copies the database to a private S3 bucket every
night at 03:00 IST. It takes nothing until it is set up:

1. Create a **private** bucket, best in another region. Turn on versioning and a
   lifecycle rule that deletes objects after 30 days.
2. Give the server's AWS key `s3:PutObject` and `s3:AbortMultipartUpload` on it,
   and nothing else.
3. Install the MongoDB Database Tools on the server (`mongodump --version`).
4. Set `BACKUP_S3_BUCKET` (and `BACKUP_S3_REGION`), then reload the worker.
5. Run the job once from the panel, under Scheduled jobs.

Turn on Atlas's own snapshots as well. They restore faster and to an exact
moment; this copy is for the day Atlas is the thing that is gone.

**A backup nobody has restored is a guess.** Once a month, into a throwaway
database on a laptop:

```sh
docker compose up -d
aws s3 cp s3://<bucket>/mongo/<day>/<file>.archive.gz - \
  | mongorestore --uri 'mongodb://localhost:27017/?directConnection=true' --archive --gzip --drop
MONGODB_URI='mongodb://localhost:27017/vokve-prod?replicaSet=rs0&directConnection=true' npm run coins:audit
```

It holds real members' data. Delete it when done (`docker compose down -v`).

## Watching it

- **Speed.** The panel's Diagnose page shows p50, p95 and p99 for each route.
  An alarm goes out when a route's p95 passes 1.5 s, or one request in twenty
  fails, over about twenty minutes (`telemetry.alerts.api*` in the config).
- **Services.** A circuit breaker opening raises an alarm that names the service
  and says what has stopped working.
- **Traces.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` and, if the collector needs a
  login, `OTEL_EXPORTER_OTLP_HEADERS`. `OTEL_SAMPLE_RATIO` is the share of
  requests traced (0.1). Every log line of a traced request has its `traceId`.
