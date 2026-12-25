import { register } from 'node:module';
import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { env } from './config/env.js';

/**
 * OpenTelemetry tracing (RULES X12): one trace a request, with the database,
 * Redis and outside calls it made and how long each took — the answer to
 * "why was this one slow" that a log line cannot give.
 *
 * Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` says where to send it, and then
 * nothing here is even loaded. Any OTLP collector takes it: Grafana Cloud,
 * Honeycomb, Jaeger, a local `otel-tui`.
 *
 * Nothing in this file may import a library that is to be traced.
 */
let stop: (() => Promise<void>) | null = null;

/**
 * A trace leaves this server for somebody else's, so it is held to what the
 * request log is (RULES X10, Z8) and further. Query strings go entirely:
 * Facebook is asked with the app secret in one, an operator searches members
 * by email in another. Telegram's bot token sits in the path.
 */
const URL_KEYS = ['url.full', 'http.url', 'http.target', 'url.path'];
const DROPPED_KEYS = ['url.query', 'client.address', 'http.client_ip', 'net.peer.ip', 'network.peer.address', 'user_agent.original', 'http.user_agent'];

function scrubText(text: string): string {
  return text
    .replace(/[^\s@"'<>{}]+@[^\s@"'<>{}]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\+\d{7,15}\b/g, '[phone]');
}

export function scrubAttributes(attributes: Attributes): void {
  for (const key of DROPPED_KEYS) delete attributes[key];
  for (const key of URL_KEYS) {
    const value = attributes[key];
    if (typeof value === 'string') attributes[key] = value.replace(/[?#].*$/, '').replace(/\/bot[^/]+/, '/bot[token]');
  }
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'string') attributes[key] = scrubText(value);
  }
}

/** The last thing a span passes before it leaves, whichever library wrote it. */
export class ScrubbingExporter implements SpanExporter {
  constructor(private readonly next: SpanExporter) {}
  export(spans: ReadableSpan[], done: Parameters<SpanExporter['export']>[1]): void {
    for (const span of spans) {
      scrubAttributes(span.attributes);
      if (span.status.message) span.status.message = scrubText(span.status.message);
      for (const event of span.events) if (event.attributes) scrubAttributes(event.attributes);
    }
    this.next.export(spans, done);
  }
  shutdown(): Promise<void> {
    return this.next.shutdown();
  }
  async forceFlush(): Promise<void> {
    await this.next.forceFlush?.();
  }
}

/** Starts tracing if it is configured. Never stops the server from starting. */
export async function startTracing(service: 'vokve-api' | 'vokve-worker', testExporter?: SpanExporter): Promise<boolean> {
  if (stop || (!env.OTEL_EXPORTER_OTLP_ENDPOINT && !testExporter)) return false;
  try {
    register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
    const [sdkNode, trace, otlp, http, express, mongodb, ioredis, undici] = await Promise.all([
      import('@opentelemetry/sdk-node'),
      import('@opentelemetry/sdk-trace'),
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/instrumentation-http'),
      import('@opentelemetry/instrumentation-express'),
      import('@opentelemetry/instrumentation-mongodb'),
      import('@opentelemetry/instrumentation-ioredis'),
      import('@opentelemetry/instrumentation-undici'),
    ]);
    // The exporter reads the endpoint and `OTEL_EXPORTER_OTLP_HEADERS` itself.
    const exporter = new ScrubbingExporter(testExporter ?? new otlp.OTLPTraceExporter());
    const sdk = sdkNode.startNodeSdk({
      logLevel: 'warn',
      resourceAttributes: { 'service.name': service, 'deployment.environment.name': env.NODE_ENV },
      spanProcessors: [new trace.BatchSpanProcessor({ exporter })],
      sampler: new trace.ParentBasedSampler({ root: new trace.TraceIdRatioBasedSampler(env.OTEL_SAMPLE_RATIO) }),
      // Traces only; and no trace headers in or out — a caller must not
      // choose what is sampled, nor Razorpay learn our trace ids.
      metricReaders: [],
      logRecordProcessors: [],
      propagators: [],
      instrumentations: [
        new http.HttpInstrumentation({
          // An uptime monitor's ping every few seconds is not a request worth keeping.
          ignoreIncomingRequestHook: request => request.url === '/' || (request.url ?? '').startsWith('/v1/health'),
        }),
        // The route that answered, not the forty routers asked before it.
        new express.ExpressInstrumentation({ ignoreLayersType: ['middleware' as never, 'router' as never] }),
        new mongodb.MongoDBInstrumentation({
          requireParentSpan: true,
          // The command and its collection, never what was asked for.
          dbStatementSerializer: command => Object.keys(command)[0] ?? '',
        }),
        new ioredis.IORedisInstrumentation({ requireParentSpan: true, dbStatementSerializer: command => command }),
        new undici.UndiciInstrumentation({ requireParentforSpans: true }),
      ],
    });
    stop = () => sdk.shutdown();
    return true;
  } catch (err) {
    // Plain stderr: the logger loads after this.
    process.stderr.write(`tracing did not start: ${err instanceof Error ? err.message : String(err)}\n`);
    return false;
  }
}

/** Sends what is waiting. Called as the process stops; never holds it up for long. */
export async function stopTracing(): Promise<void> {
  if (!stop) return;
  const ending = stop;
  stop = null;
  await Promise.race([ending().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 3_000).unref())]);
}
