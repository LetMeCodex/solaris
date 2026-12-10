/**
 * Resilient HTTP/2 fetch & session-token lifecycle manager for Google Photorealistic 3D Tiles.
 *
 * Eliminates the three classic failure modes of `GoogleCloudAuthPlugin({ autoRefreshToken: true })`:
 *  1. `429 Too Many Requests` / `503 Service Unavailable` cascades: handled per-tile with
 *     exponential backoff + jitter (`300ms * 2^attempt + rand(0..250ms)`, max 3 retries) without
 *     EVER refreshing `root.json` or imposing a global freeze.
 *  2. Duplicate `root.json` session-quota burns: concurrent expired-session (`400`/`401`/`403`)
 *     or proactive 2.5-hour refresh calls coalesce onto a single in-flight promise, and tiles
 *     whose stale token was already superseded reuse the freshly obtained token immediately.
 *  3. Aborted-request leaks: native `Response` objects and `AbortSignal`s are preserved verbatim;
 *     aborted requests cancel backoff timers immediately without retrying or aborting shared
 *     session refreshes.
 */

export const GOOGLE_3D_TILES_ROOT_URL = 'https://tile.googleapis.com/v1/3dtiles/root.json';
export const DEFAULT_PROACTIVE_REFRESH_MS = 2.5 * 60 * 60 * 1000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BACKOFF_BASE_MS = 300;
export const DEFAULT_BACKOFF_JITTER_MS = 250;
export const DEFAULT_MIN_REFRESH_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT = 12;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const PROACTIVE_FAILURE_COOLDOWN_MS = 60_000;

export interface PhotorealResilienceOptions {
  apiToken: string;
  rootUrl?: string;
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffJitterMs?: number;
  proactiveRefreshMs?: number;
  minRefreshIntervalMs?: number;
  /** Max concurrent end-to-end (headers + arrayBuffer body) transfers. Default 12. */
  maxConcurrent?: number;
  /** Per-request end-to-end timeout in ms (headers + body drain). Default 10000 ms. */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onSessionToken?: (token: string) => void;
  onAuthFailure?: (status: number, url: string) => void;
}

export interface PhotorealResilienceStats {
  requests: number;
  retryCount429: number;
  retryCount503: number;
  rootFetches: number;
  sessionRefreshes: number;
  authFailures: number;
  timeouts: number;
}

function createAbortError(message = 'The operation was aborted.'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

/**
 * Exponential backoff + uniform jitter for transient HTTP 429 / 503 responses:
 * `baseMs * 2^attempt + random() * jitterMs` (default `300ms * 2^attempt + rand(0..250ms)`).
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  jitterMs = DEFAULT_BACKOFF_JITTER_MS,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const jitter = Math.max(0, Math.min(1, random())) * Math.max(0, jitterMs);
  return baseMs * 2 ** safeAttempt + jitter;
}

/** Abort-aware timer promise that clears its timeout immediately when `signal` aborts. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Extract the Google Map Tiles `session` query token from a `root.json` payload. */
export function extractSessionToken(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null;
  const rec = json as Record<string, unknown>;
  if (typeof rec.session === 'string' && rec.session.length > 0) {
    return rec.session;
  }
  const stack: unknown[] = rec.root ? [rec.root] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const tile = node as {
      content?: { uri?: string; url?: string };
      children?: unknown[];
    };
    const uri = tile.content?.uri ?? tile.content?.url;
    if (typeof uri === 'string' && uri.includes('session=')) {
      const qIdx = uri.indexOf('?');
      if (qIdx >= 0) {
        const token = new URLSearchParams(uri.slice(qIdx + 1)).get('session');
        if (token) return token;
      }
    }
    if (Array.isArray(tile.children)) {
      for (let i = tile.children.length - 1; i >= 0; i--) {
        stack.push(tile.children[i]);
      }
    }
  }
  return null;
}

const PERMANENT_AUTH_BODY_RE =
  /api[\s_-]*key|billing|referer|referrer|not\s+enabled|not\s+activated|forbidden\s+origin|quota|permission_denied/i;
const INVALID_SESSION_BODY_RE = /session|expired|invalid.*token|token.*invalid|unauthenticated/i;

/**
 * Determines whether a non-root tile error response represents a genuinely expired or invalid
 * session token (eligible for a single coalesced `root.json` refresh) vs a transient rate limit
 * (`429`), missing tile (`404`), or permanent API-key / billing rejection.
 */
export function isInvalidSessionStatus(status: number, bodyText = ''): boolean {
  if (status === 400) {
    return INVALID_SESSION_BODY_RE.test(bodyText);
  }
  if (status === 401 || status === 403) {
    if (bodyText && PERMANENT_AUTH_BODY_RE.test(bodyText) && !/session|expired/i.test(bodyText)) {
      return false;
    }
    return true;
  }
  return false;
}

async function readResponseTextSafe(res: Response): Promise<string> {
  try {
    if (typeof res.clone === 'function') {
      return await res.clone().text();
    }
  } catch {
    // Response body unavailable or already disturbed; treat as empty.
  }
  return '';
}

async function readResponseJsonSafe(res: Response): Promise<unknown> {
  try {
    if (typeof res.clone === 'function') {
      return await res.clone().json();
    }
    return await res.json();
  } catch {
    return null;
  }
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  cleanup?: () => void;
}

export class PhotorealResilience {
  private readonly apiToken: string;
  private readonly rootUrl: string;
  private readonly rootPathname: string;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffJitterMs: number;
  private readonly proactiveRefreshMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onSessionToken?: (token: string) => void;
  private readonly onAuthFailure?: (status: number, url: string) => void;

  private maxConcurrent: number;
  private activeTransfers = 0;
  private readonly slotWaiters: SemaphoreWaiter[] = [];

  private _sessionToken: string | null = null;
  private _sessionEstablishedAtMs = 0;
  private lastRefreshAttemptAtMs = 0;
  private lastRefreshCompletedAtMs = 0;
  private nextProactiveAttemptAtMs = 0;
  private refreshPromise: Promise<string | null> | null = null;
  private readonly disposeController = new AbortController();
  private disposed = false;

  public readonly stats: PhotorealResilienceStats = {
    requests: 0,
    retryCount429: 0,
    retryCount503: 0,
    rootFetches: 0,
    sessionRefreshes: 0,
    authFailures: 0,
    timeouts: 0,
  };

  constructor(options: PhotorealResilienceOptions) {
    this.apiToken = options.apiToken;
    this.rootUrl = options.rootUrl ?? GOOGLE_3D_TILES_ROOT_URL;
    this.rootPathname = new URL(this.rootUrl).pathname.toLowerCase();
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffJitterMs = options.backoffJitterMs ?? DEFAULT_BACKOFF_JITTER_MS;
    this.proactiveRefreshMs = options.proactiveRefreshMs ?? DEFAULT_PROACTIVE_REFRESH_MS;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? sleepWithAbort;
    this.onSessionToken = options.onSessionToken;
    this.onAuthFailure = options.onAuthFailure;
  }

  public get sessionToken(): string | null {
    return this._sessionToken;
  }

  public get sessionEstablishedAtMs(): number {
    return this._sessionEstablishedAtMs;
  }

  /** Number of end-to-end HTTP transfers (headers + body drain) currently holding a semaphore slot. */
  public get activeTransferCount(): number {
    return this.activeTransfers;
  }

  /** Current maximum concurrent end-to-end transfers enforced by the body-draining semaphore. */
  public getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  /** Dynamically adjust concurrent end-to-end transfers (e.g. 6 while preloading aircraft, 12 live). */
  public setMaxConcurrent(max: number): void {
    const clamped = Math.max(1, Math.floor(Number.isFinite(max) ? max : DEFAULT_MAX_CONCURRENT));
    if (this.maxConcurrent === clamped) return;
    this.maxConcurrent = clamped;
    this.drainSlotWaiters();
  }

  private acquireSlot(signal?: AbortSignal, priorityFront = false): Promise<void> {
    if (signal?.aborted || this.disposed) {
      return Promise.reject(createAbortError());
    }
    if (this.activeTransfers < this.maxConcurrent && this.slotWaiters.length === 0) {
      this.activeTransfers++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.slotWaiters.indexOf(waiter);
          if (idx >= 0) this.slotWaiters.splice(idx, 1);
          reject(createAbortError());
        };
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (priorityFront) {
        this.slotWaiters.unshift(waiter);
      } else {
        this.slotWaiters.push(waiter);
      }
    });
  }

  private releaseSlot(): void {
    this.activeTransfers = Math.max(0, this.activeTransfers - 1);
    this.drainSlotWaiters();
  }

  private drainSlotWaiters(): void {
    while (this.activeTransfers < this.maxConcurrent && this.slotWaiters.length > 0) {
      const waiter = this.slotWaiters.shift()!;
      waiter.cleanup?.();
      if (waiter.signal?.aborted || this.disposed) {
        waiter.reject(createAbortError());
        continue;
      }
      this.activeTransfers++;
      waiter.resolve();
    }
  }

  private isRootRequest(parsed: URL): boolean {
    const p = parsed.pathname.toLowerCase();
    return p === this.rootPathname || p.endsWith('/root.json');
  }

  private recordSessionToken(token: string | null): void {
    if (!token) return;
    this._sessionToken = token;
    this._sessionEstablishedAtMs = this.now();
    this.nextProactiveAttemptAtMs = 0;
    this.onSessionToken?.(token);
  }

  /**
   * Executes one end-to-end HTTP transfer (headers + full body drain) inside the concurrency
   * semaphore and per-request timeout, returning a buffered native `Response` so `downloadQueue`
   * never opens unbounded simultaneous HTTP/2 body streams and no slot can hang permanently.
   */
  private async performSingleTransfer(
    url: string,
    options: RequestInit | undefined,
    isRoot: boolean,
    isFirstAttempt: boolean,
  ): Promise<Response> {
    const callerSignal = options?.signal ?? undefined;
    if (callerSignal?.aborted || this.disposed) {
      throw createAbortError();
    }

    await this.acquireSlot(callerSignal, isRoot);

    const attemptController = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => attemptController.abort();
    const onDisposeAbort = (): void => attemptController.abort();
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const cancelBodySafe = (response: Response): void => {
      try {
        void Promise.resolve(response.body?.cancel?.()).catch(() => {});
      } catch {
        // Ignore cancel errors on synthetic/already-closed/locked streams
      }
    };

    try {
      if (callerSignal?.aborted || this.disposed) {
        throw createAbortError();
      }
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      this.disposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });

      if (this.requestTimeoutMs > 0 && Number.isFinite(this.requestTimeoutMs)) {
        timeoutId = setTimeout(() => {
          timedOut = true;
          attemptController.abort();
        }, this.requestTimeoutMs);
      }

      this.stats.requests++;
      if (isRoot && isFirstAttempt) {
        this.stats.rootFetches++;
      }

      const reqInit: RequestInit = options
        ? { ...options, signal: attemptController.signal }
        : { signal: attemptController.signal };

      const res = await awaitWithAbort(this.fetchImpl(url, reqInit), attemptController.signal);

      if (callerSignal?.aborted || this.disposed || attemptController.signal.aborted) {
        cancelBodySafe(res);
        throw createAbortError();
      }

      const headers = new Headers(res.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');

      if (res.ok) {
        const isNullBodyStatus = res.status === 204 || res.status === 205 || res.status === 304;
        const body = isNullBodyStatus
          ? null
          : await awaitWithAbort(res.arrayBuffer(), attemptController.signal);
        if (callerSignal?.aborted || this.disposed || attemptController.signal.aborted) {
          throw createAbortError();
        }
        return new Response(body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }

      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const errBuf = await awaitWithAbort(
          res.arrayBuffer().catch((err) => {
            if (callerSignal?.aborted || this.disposed || attemptController.signal.aborted || isAbortError(err)) {
              throw err;
            }
            return new ArrayBuffer(0);
          }),
          attemptController.signal,
        );
        if (callerSignal?.aborted || this.disposed || attemptController.signal.aborted) {
          throw createAbortError();
        }
        return new Response(errBuf, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      }

      // 429 / 503 / other errors: cancel stream immediately without awaiting so HTTP/2 slot frees cleanly
      cancelBodySafe(res);
      return res;
    } catch (err) {
      if (callerSignal?.aborted || this.disposed) {
        throw createAbortError();
      }
      if (timedOut) {
        this.stats.timeouts++;
        throw createAbortError(`Request timed out after ${this.requestTimeoutMs}ms`);
      }
      if (isAbortError(err)) {
        throw createAbortError();
      }
      throw err;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.disposeController.signal.removeEventListener('abort', onDisposeAbort);
      this.releaseSlot();
    }
  }

  private async fetchWithBackoff(
    url: string,
    options: RequestInit | undefined,
    isRoot: boolean,
  ): Promise<Response> {
    const signal = options?.signal ?? undefined;
    let attempt = 0;

    while (true) {
      if (signal?.aborted || this.disposed) {
        throw createAbortError();
      }

      const res = await this.performSingleTransfer(url, options, isRoot, attempt === 0);

      if (signal?.aborted || this.disposed) {
        throw createAbortError();
      }

      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        if (res.status === 429) this.stats.retryCount429++;
        else this.stats.retryCount503++;

        const delayMs = computeBackoffDelayMs(
          attempt,
          this.backoffBaseMs,
          this.backoffJitterMs,
          this.random,
        );
        attempt++;
        await this.sleep(delayMs, signal);
        continue;
      }

      return res;
    }
  }

  /**
   * Coalesces concurrent session refreshes into a single `root.json` request.
   * Passing `failedToken` ensures tiles whose old token was already replaced by a just-completed
   * refresh immediately receive the new token without burning another `root.json` call.
   */
  public refreshSession(failedToken?: string | null): Promise<string | null> {
    if (this.disposed) return Promise.resolve(null);

    if (
      failedToken !== undefined &&
      this._sessionToken !== null &&
      this._sessionToken !== failedToken
    ) {
      return Promise.resolve(this._sessionToken);
    }

    if (this.refreshPromise !== null) {
      return this.refreshPromise;
    }

    const nowMs = this.now();
    const recentlyAttempted =
      this.lastRefreshAttemptAtMs > 0 && nowMs - this.lastRefreshAttemptAtMs < this.minRefreshIntervalMs;
    const recentlyCompleted =
      this.lastRefreshCompletedAtMs > 0 && nowMs - this.lastRefreshCompletedAtMs < this.minRefreshIntervalMs;
    if ((recentlyAttempted || recentlyCompleted) && (failedToken === undefined || failedToken === this._sessionToken)) {
      return Promise.resolve(null);
    }

    const rootUrl = new URL(this.rootUrl);
    rootUrl.searchParams.set('key', this.apiToken);
    rootUrl.searchParams.delete('session');

    this.lastRefreshAttemptAtMs = nowMs;
    this.stats.sessionRefreshes++;

    const run = (async (): Promise<string | null> => {
      try {
        const res = await this.fetchWithBackoff(
          rootUrl.toString(),
          { signal: this.disposeController.signal },
          true,
        );
        if (res.status === 401 || res.status === 403) {
          this.stats.authFailures++;
          this.onAuthFailure?.(res.status, rootUrl.toString());
          return null;
        }
        if (!res.ok) {
          this.nextProactiveAttemptAtMs = this.now() + PROACTIVE_FAILURE_COOLDOWN_MS;
          return null;
        }
        const json = await readResponseJsonSafe(res);
        const nextToken = extractSessionToken(json);
        if (nextToken) {
          this.recordSessionToken(nextToken);
          this.lastRefreshCompletedAtMs = this.now();
        } else {
          this.nextProactiveAttemptAtMs = this.now() + PROACTIVE_FAILURE_COOLDOWN_MS;
        }
        return nextToken;
      } catch {
        this.nextProactiveAttemptAtMs = this.now() + PROACTIVE_FAILURE_COOLDOWN_MS;
        return null;
      } finally {
        this.refreshPromise = null;
      }
    })();

    this.refreshPromise = run;
    return run;
  }

  /**
   * Fetch a 3D Tiles URL (`root.json`, sub-tileset `.json`, or `.glb` content), returning a
   * native `Response` while preserving `AbortSignal` semantics.
   */
  public async fetchData(url: string, options?: RequestInit): Promise<Response> {
    const signal = options?.signal ?? undefined;
    if (signal?.aborted || this.disposed) {
      throw createAbortError();
    }

    const parsed = new URL(url, this.rootUrl);
    const isRoot = this.isRootRequest(parsed);

    if (isRoot) {
      parsed.searchParams.set('key', this.apiToken);
      parsed.searchParams.delete('session');
      const res = await this.fetchWithBackoff(parsed.toString(), options, true);
      if (res.ok) {
        const json = await readResponseJsonSafe(res);
        const token = extractSessionToken(json);
        if (token) {
          this.recordSessionToken(token);
        }
      } else if (res.status === 401 || res.status === 403) {
        this.stats.authFailures++;
        this.onAuthFailure?.(res.status, parsed.toString());
      }
      return res;
    }

    // Proactive session refresh after 2.5 hours (coalesced across all concurrent requests).
    const nowMs = this.now();
    if (
      this._sessionToken !== null &&
      this._sessionEstablishedAtMs > 0 &&
      nowMs - this._sessionEstablishedAtMs >= this.proactiveRefreshMs &&
      nowMs >= this.nextProactiveAttemptAtMs
    ) {
      await awaitWithAbort(this.refreshSession(this._sessionToken), signal);
    } else if (this.refreshPromise !== null) {
      await awaitWithAbort(this.refreshPromise, signal);
    }

    const tokenUsed = this._sessionToken;
    parsed.searchParams.set('key', this.apiToken);
    if (this._sessionToken) {
      parsed.searchParams.set('session', this._sessionToken);
    }

    let res = await this.fetchWithBackoff(parsed.toString(), options, false);

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const bodyText = await readResponseTextSafe(res);
      if (isInvalidSessionStatus(res.status, bodyText)) {
        const refreshedToken = await awaitWithAbort(this.refreshSession(tokenUsed), signal);
        if (refreshedToken) {
          parsed.searchParams.set('session', refreshedToken);
          res = await this.fetchWithBackoff(parsed.toString(), options, false);
          if (res.status === 401 || res.status === 403) {
            this.stats.authFailures++;
            this.onAuthFailure?.(res.status, parsed.toString());
          }
          return res;
        }
      } else if (res.status === 401 || res.status === 403) {
        this.stats.authFailures++;
        this.onAuthFailure?.(res.status, parsed.toString());
      }
    }

    return res;
  }

  public dispose(): void {
    this.disposed = true;
    this.disposeController.abort();
    this.refreshPromise = null;
    for (const waiter of this.slotWaiters.splice(0)) {
      waiter.cleanup?.();
      waiter.reject(createAbortError());
    }
  }
}

/**
 * High-priority 3D Tiles plugin (`priority = -10`, runs before `GoogleCloudAuthPlugin`) that
 * routes all `TilesRenderer.fetchData` requests through `PhotorealResilience`.
 */
export class PhotorealResiliencePlugin {
  public readonly name = 'SOLARIS_PHOTOREAL_RESILIENCE';
  public readonly priority = -10;
  public readonly resilience: PhotorealResilience;

  constructor(resilience: PhotorealResilience) {
    this.resilience = resilience;
  }

  public fetchData(url: string, options?: RequestInit): Promise<Response> {
    return this.resilience.fetchData(url, options);
  }

  public dispose(): void {
    this.resilience.dispose();
  }
}
