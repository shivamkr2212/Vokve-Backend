import { logger } from './logger.js';

/**
 * Circuit breakers for the services this server leans on (RULES D13): the
 * payment gateway, the mail server, Facebook, Apple, Google, push, Redis.
 *
 * Each of those calls already gives up after a few seconds. What a timeout
 * cannot do is remember: with the gateway down, every checkout waited its
 * own ten seconds to learn what the last fifty had just been told, and held
 * a connection while it did. A breaker counts failures in a row, and past
 * the limit answers at once — with the same error the caller already turns
 * into "try again in a moment" — until a pause is over and one call is let
 * through to see whether the service is back.
 *
 * Per process, on purpose: a shared one would need Redis, which is one of
 * the things that can be down.
 */
export class CircuitOpenError extends Error {
  constructor(readonly service: string) {
    super(`${service} is not answering; not asked again yet`);
    this.name = 'CircuitOpenError';
  }
}

export type BreakerState = 'closed' | 'open' | 'half_open';

interface Options<E> {
  /** Failures in a row before it opens. */
  failures?: number;
  /** How long it stays open before one call is let through. */
  openMs?: number;
  /** Whether an error is the service failing, rather than the service refusing this one request. */
  isFailure?: (error: E) => boolean;
}

export class Breaker {
  private inARow = 0;
  private openedAt: number | null = null;
  private trial = false;
  private readonly limit: number;
  private readonly openMs: number;
  private readonly isFailure: (error: unknown) => boolean;

  constructor(readonly name: string, options: Options<unknown> = {}) {
    this.limit = options.failures ?? 5;
    this.openMs = options.openMs ?? 30_000;
    this.isFailure = options.isFailure ?? (() => true);
    registry.set(name, this);
  }

  get state(): BreakerState {
    if (this.openedAt === null) return 'closed';
    return Date.now() - this.openedAt >= this.openMs ? 'half_open' : 'open';
  }

  /** Runs `work`, or throws `CircuitOpenError` without running it while the service is taken to be down. */
  async run<T>(work: () => Promise<T>, answeredBadly?: (result: T) => boolean): Promise<T> {
    const state = this.state;
    if (state === 'open' || (state === 'half_open' && this.trial)) throw new CircuitOpenError(this.name);
    if (state === 'half_open') this.trial = true;
    try {
      return await this.observe(work, answeredBadly);
    } finally {
      this.trial = false;
    }
  }

  /**
   * Runs `work` whatever the state, and only learns from it. For work that
   * must be tried even when it will probably fail — a refund has a fixed
   * number of attempts, and one spent on a breaker is one never sent.
   */
  async observe<T>(work: () => Promise<T>, answeredBadly?: (result: T) => boolean): Promise<T> {
    let result: T;
    try {
      result = await work();
    } catch (error) {
      if (this.isFailure(error)) this.failed(error);
      else this.succeeded();
      throw error;
    }
    if (answeredBadly?.(result)) this.failed(null);
    else this.succeeded();
    return result;
  }

  private succeeded(): void {
    if (this.openedAt !== null) {
      logger.info({ service: this.name, downMs: Date.now() - this.openedAt }, 'breaker.closed');
    }
    this.inARow = 0;
    this.openedAt = null;
  }

  private failed(error: unknown): void {
    this.inARow += 1;
    const wasOpen = this.openedAt !== null;
    if (!wasOpen && this.inARow < this.limit) return;
    this.openedAt = Date.now();
    if (wasOpen) return;
    const reason = error instanceof Error ? error.message : 'answered with a server error';
    logger.error({ service: this.name, failures: this.inARow, reason }, 'breaker.opened');
    for (const listener of openListeners) listener(this.name, reason);
  }

  /** Closed, with nothing counted: for tests, and for a service that has just been set up again. */
  reset(): void {
    this.inARow = 0;
    this.openedAt = null;
    this.trial = false;
  }
}

const registry = new Map<string, Breaker>();
const openListeners = new Set<(service: string, reason: string) => void>();

/**
 * Told when a breaker opens. A listener rather than a call to the alarms
 * from here: the alarms send mail, and mail has a breaker.
 */
export function onBreakerOpen(listener: (service: string, reason: string) => void): void {
  openListeners.add(listener);
}

/** Every breaker in this process and where it stands. */
export function breakerStates(): { service: string; state: BreakerState }[] {
  return [...registry.values()].map(breaker => ({ service: breaker.name, state: breaker.state }));
}

/** For tests. */
export function resetBreakers(): void {
  for (const breaker of registry.values()) breaker.reset();
}

/** An HTTP answer that means the service is unwell, as opposed to one that refuses this request. */
export const serverFailed = (response: { status: number }): boolean => response.status >= 500 || response.status === 429;
