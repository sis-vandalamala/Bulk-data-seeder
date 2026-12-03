import axios from 'axios';
import { AsyncLocalStorage } from 'async_hooks';

export type ApiLogEntry = {
	url: string;
	method: string;
	status?: number | string;
	durationMs?: number;
	error?: string;
	startTime?: string; // ISO
	endTime?: string; // ISO
	timestamp: string;
};

// ---------------------------------------------------------------------------
// Per-run context. Several users can seed at the same time, so everything that used to be
// process-wide (API logger, Stop flag, abort signal, gateway throttle) lives on a RunContext that
// follows the run through its async calls (AsyncLocalStorage). Code running outside any run
// (login, dropdown data) uses a shared fallback context.
// ---------------------------------------------------------------------------
export class RunContext {
	logger: ((entry: ApiLogEntry) => void) | undefined;
	throttleNotifier: ((message: string) => void) | undefined;
	cancelled = false;
	abort = new AbortController();
	blockedUntil = 0;
	blockLevel = 0;
	maxInFlight = Number.POSITIVE_INFINITY;
	inFlight = 0;
	successStreak = 0;
}
const runStore = new AsyncLocalStorage<RunContext>();
const fallbackContext = new RunContext();
const currentContext = () => runStore.getStore() || fallbackContext;
export function createRunContext() { return new RunContext(); }
export function runInContext<T>(ctx: RunContext, fn: () => T): T { return runStore.run(ctx, fn); }

// Every axios call picks up the signal of the run it belongs to (unless the call set its own).
axios.interceptors.request.use((config) => {
	if (!config.signal) config.signal = currentContext().abort.signal;
	return config;
});

export function setGlobalApiLogger(fn?: (entry: ApiLogEntry) => void) {
	currentContext().logger = fn;
}

// Minimal non-blocking log emitter — uses setImmediate so it won't block the current
// event loop tick and keeps API call hot paths fast.
// An entry goes to the call's own logFn when one is given, otherwise to the global logger.
// (Sending to both produced every log line twice whenever the caller passed the global logger as logFn.)
function emitLog(entry: ApiLogEntry, logFn?: (entry: ApiLogEntry) => void) {
	try {
		const runLogger = currentContext().logger; // capture now: the deliver callback runs outside the run's context
		const deliver = () => {
			try {
				if (logFn) logFn(entry);
				else if (runLogger) runLogger(entry);
			} catch (e) {}
			// console fallback can be enabled explicitly in env for developer visibility
			try { consoleFallback(entry); } catch (e) {}
		};
		if (typeof setImmediate === 'function') setImmediate(deliver);
		else Promise.resolve().then(deliver);
	} catch (e) {
		// swallow any logging errors to avoid affecting API paths
	}
}

// If no logger is configured, optionally print concise logs to console for dev visibility.
function consoleFallback(entry: ApiLogEntry) {
	try {
		const enabled = (process && process.env && (process.env.ENABLE_CONSOLE_LOGS === '1' || process.env.NODE_ENV !== 'production'));
		if (!enabled) return;
		const statusVal = entry.status;
		const statusStr = statusVal != null ? String(statusVal).toLowerCase() : '';
		const statusNum = typeof statusVal === 'number' ? statusVal : (Number.isFinite(Number(statusVal)) ? Number(statusVal) : NaN);
		const isErrorStatus = (!Number.isNaN(statusNum) && statusNum >= 400) || statusStr === 'error' || statusStr.startsWith('4') || statusStr.startsWith('5');
		const shouldLog = Boolean(entry.error) || isErrorStatus;
		if (!shouldLog) return;
		const dur = entry.durationMs != null ? `${entry.durationMs}ms` : '-';
		const status = entry.status != null ? String(entry.status) : 'error';
		try { console.error(`[api] ${entry.method} ${entry.url} ${status} ${dur}${entry.error ? ` :: ${entry.error}` : ''}`); } catch (e) {}
	} catch (e) { /* ignore fallback errors */ }
}

async function postJsonOnce(url: string, payload: any, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	// debug logging suppressed
	const start = Date.now();
	const startIso = new Date(start).toISOString();
	const opts: any = { timeout };
	if (headers && Object.keys(headers).length) opts.headers = headers;
	try {
		const res = await axios.post(url, payload, opts);
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const entry: ApiLogEntry = { url, method: 'POST', status: res.status, durationMs: duration, startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		return res.data;
	} catch (err: any) {
			const end = Date.now();
			const endIso = new Date(end).toISOString();
			const duration = end - start;
			const resp = err && err.response ? err.response : undefined;
			const statusVal = resp && resp.status ? resp.status : 'error';
			const entry: ApiLogEntry = { url, method: 'POST', status: statusVal, durationMs: duration, error: formatErrorWithBody(err, resp), startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		throw err;
	}
}

async function putJsonOnce(url: string, payload: any, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	const start = Date.now();
	const startIso = new Date(start).toISOString();
	const opts: any = { timeout };
	if (headers && Object.keys(headers).length) opts.headers = headers;
	try {
		const res = await axios.put(url, payload, opts);
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const entry: ApiLogEntry = { url, method: 'PUT', status: res.status, durationMs: duration, startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		return res.data;
	} catch (err: any) {
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const resp = err && err.response ? err.response : undefined;
		const statusVal = resp && resp.status ? resp.status : 'error';
		const entry: ApiLogEntry = { url, method: 'PUT', status: statusVal, durationMs: duration, error: formatErrorWithBody(err, resp), startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		throw err;
	}
}

// Include the response body in the logged error so validation/conflict reasons
// from the target API (e.g. "duplicate name", "facilityId required") are visible
// in the Output Log instead of just a generic "Request failed with status code X".
export function formatErrorWithBody(err: any, resp?: any) {
	let base = err && err.message ? err.message : String(err);
	if (!resp) return base;
	const allowHeader = resp.headers && (resp.headers.allow || resp.headers.Allow);
	if (allowHeader) base = `${base} :: Allow: ${allowHeader}`;
	if (resp.data === undefined || resp.data === null) return base;
	try {
		const bodyStr = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
		return bodyStr ? `${base} :: ${bodyStr}` : base;
	} catch (e) {
		return base;
	}
}

// Human-readable, single-line description of a failed API call:
// "HTTP 400 POST /api/CaseSummaryComplex/Gemini/UpsertCaseSummary — {"message":"..."}"
// Falls back to the plain error message for non-HTTP errors (timeouts, ECONNRESET, thrown Errors).
export function describeApiError(err: any): string {
	if (!err) return 'Unknown error';
	const resp = err.response;
	const cfg = err.config;
	if (resp || cfg) {
		const method = cfg && cfg.method ? String(cfg.method).toUpperCase() : '';
		let path = '';
		try { path = cfg && cfg.url ? new URL(cfg.url).pathname : ''; } catch (e) { path = cfg && cfg.url ? String(cfg.url) : ''; }
		const where = [method, path].filter(Boolean).join(' ');
		if (!resp) {
			const code = err.code ? ` (${err.code})` : '';
			return `${where ? where + ': ' : ''}no response — ${err.message || String(err)}${code}`;
		}
		let body = '';
		try {
			const d = resp.data;
			if (d !== undefined && d !== null && d !== '') {
				body = typeof d === 'string' ? d : JSON.stringify(d);
				if (body.length > 1500) body = body.slice(0, 1500) + '…';
			}
		} catch (e) {}
		const emptyMsg = body === '' || body === '{"message":""}' ? ' (API returned no error message)' : '';
		return `HTTP ${resp.status} ${where}${body ? ' — ' + body : ''}${emptyMsg}`;
	}
	return err.message ? String(err.message) : String(err);
}

async function deleteJsonOnce(url: string, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	const start = Date.now();
	const startIso = new Date(start).toISOString();
	const opts: any = { timeout };
	if (headers && Object.keys(headers).length) opts.headers = headers;
	try {
		const res = await axios.delete(url, opts);
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const entry: ApiLogEntry = { url, method: 'DELETE', status: res.status, durationMs: duration, startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		return res.data;
	} catch (err: any) {
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const resp = err && err.response ? err.response : undefined;
		const statusVal = resp && resp.status ? resp.status : 'error';
		const entry: ApiLogEntry = { url, method: 'DELETE', status: statusVal, durationMs: duration, error: formatErrorWithBody(err, resp), startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		throw err;
	}
}

// Network-level failures (connection reset / refused, DNS hiccups) with no HTTP response.
// Timeouts are excluded so a slow endpoint is not hit repeatedly.
const RETRYABLE_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_SOCKET_CONNECTION_TIMEOUT', 'ENOENT']); // ENOENT = transient DNS failure (getaddrinfo ENOENT)
const GET_MAX_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Run control: Stop button + automatic throttling when the SIS gateway/WAF blocks us
// (HTTP 403 with an HTML "The request is blocked" page).
// ---------------------------------------------------------------------------
export const RUN_STOPPED_MESSAGE = 'Run stopped by user';
const BLOCK_BASE_PAUSE_MS = 60000;
const BLOCK_MAX_PAUSE_MS = 300000;
const BLOCK_MAX_ATTEMPTS = 8;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Stop aborts every in-flight request of one run at once (the request interceptor above attaches the run's signal).
export function resetRunControl() {
	const c = currentContext();
	c.cancelled = false; c.blockedUntil = 0; c.blockLevel = 0; c.successStreak = 0; c.maxInFlight = Number.POSITIVE_INFINITY; c.inFlight = 0;
	c.abort = new AbortController();
}
export function cancelRun(ctx?: RunContext) { const c = ctx || currentContext(); c.cancelled = true; try { c.abort.abort(); } catch (e) {} }
export function isRunCancelled() { return currentContext().cancelled; }
export function setThrottleNotifier(fn?: (message: string) => void) { currentContext().throttleNotifier = fn; }
function stoppedError() { const e: any = new Error(RUN_STOPPED_MESSAGE); e.code = 'RUN_STOPPED'; return e; }

async function waitForGate(c: RunContext) {
	for (;;) {
		if (c.cancelled) throw stoppedError();
		const wait = c.blockedUntil - Date.now();
		if (wait <= 0) return;
		await sleepMs(Math.min(wait, 1000));
	}
}
async function acquireSlot(c: RunContext) {
	while (c.inFlight >= c.maxInFlight) {
		if (c.cancelled) throw stoppedError();
		await sleepMs(100);
	}
	c.inFlight += 1;
}
function isGatewayBlock(err: any) {
	const resp = err && err.response;
	if (!resp || resp.status !== 403) return false;
	const body = typeof resp.data === 'string' ? resp.data : '';
	return /request is blocked|service unavailable|<html/i.test(body);
}
// Recovery: after a streak of successful calls, ease the throttle back (shorter next pause, one more parallel request).
const RECOVERY_STREAK = 20;
const RECOVERY_MAX_PARALLEL = 6;
function onCallSuccess(c: RunContext) {
	if (c.blockLevel === 0 && !Number.isFinite(c.maxInFlight)) return;
	c.successStreak += 1;
	if (c.successStreak < RECOVERY_STREAK) return;
	c.successStreak = 0;
	if (c.blockLevel > 0) c.blockLevel -= 1;
	if (Number.isFinite(c.maxInFlight)) c.maxInFlight = c.maxInFlight + 1 > RECOVERY_MAX_PARALLEL ? Number.POSITIVE_INFINITY : c.maxInFlight + 1;
}
function onGatewayBlock(c: RunContext) {
	if (Date.now() < c.blockedUntil) return; // another case already triggered this pause
	c.successStreak = 0;
	c.blockLevel += 1;
	const pause = Math.min(BLOCK_BASE_PAUSE_MS * Math.pow(2, c.blockLevel - 1), BLOCK_MAX_PAUSE_MS);
	c.blockedUntil = Date.now() + pause;
	c.maxInFlight = Math.max(1, Math.min(Number.isFinite(c.maxInFlight) ? c.maxInFlight - 1 : 3, 3));
	const msg = `The SIS gateway blocked requests (403). Pausing all cases for ${Math.round(pause / 1000)}s and limiting parallel requests to ${c.maxInFlight}.`;
	try { if (c.throttleNotifier) c.throttleNotifier(msg); } catch (e) {}
}

// Runs one API call with: Stop support, gateway-block pause + retry, and retry on dropped connections.
export async function withResilience<T>(call: () => Promise<T>, maxNetworkAttempts: number): Promise<T> {
	const c = currentContext();
	let networkAttempts = 0;
	let blockAttempts = 0;
	for (;;) {
		await waitForGate(c);
		await acquireSlot(c);
		try {
			const result = await call();
			onCallSuccess(c);
			return result;
		} catch (err: any) {
			if (c.cancelled) throw stoppedError();
			if (isGatewayBlock(err)) {
				blockAttempts += 1;
				if (blockAttempts > BLOCK_MAX_ATTEMPTS) throw err;
				onGatewayBlock(c);
				continue;
			}
			const retryable = err && !err.response && RETRYABLE_NETWORK_CODES.has(String(err.code || ''));
			networkAttempts += 1;
			if (!retryable || networkAttempts >= maxNetworkAttempts) throw err;
			await sleepMs(500 * networkAttempts + Math.floor(Math.random() * 400));
		} finally {
			c.inFlight = Math.max(0, c.inFlight - 1);
		}
	}
}

// GETs are idempotent, so dropped connections (seen as "read ECONNRESET" on the target API) are retried.
export function getJson(url: string, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	return withResilience(() => getJsonOnce(url, timeout, headers, logFn), GET_MAX_ATTEMPTS);
}

async function getJsonOnce(url: string, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	const start = Date.now();
	const startIso = new Date(start).toISOString();
	const opts: any = { timeout };
	if (headers && Object.keys(headers).length) opts.headers = headers;
	try {
		const res = await axios.get(url, opts);
		const end = Date.now();
		const endIso = new Date(end).toISOString();
		const duration = end - start;
		const entry: ApiLogEntry = { url, method: 'GET', status: res.status, durationMs: duration, startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		return res.data;
	} catch (err: any) {
			const end = Date.now();
			const endIso = new Date(end).toISOString();
			const duration = end - start;
			const resp = err && err.response ? err.response : undefined;
			const statusVal = resp && resp.status ? resp.status : 'error';
			const entry: ApiLogEntry = { url, method: 'GET', status: statusVal, durationMs: duration, error: formatErrorWithBody(err, resp), startTime: startIso, endTime: endIso, timestamp: endIso };
		emitLog(entry, logFn);
		throw err;
	}
}


// Writes are retried only when the connection dropped with no HTTP response (never on 4xx/5xx), with backoff.
const WRITE_MAX_ATTEMPTS = 5;
export function withWriteRetry<T>(call: () => Promise<T>): Promise<T> {
	return withResilience(call, WRITE_MAX_ATTEMPTS);
}

// Single attempt, no gateway-block pause/retry: used for interactive Login so a 403 is reported immediately.
export function postJsonFailFast(url: string, payload: any, timeout = 30000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	return postJsonOnce(url, payload, timeout, headers, logFn);
}

export function postJson(url: string, payload: any, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	return withWriteRetry(() => postJsonOnce(url, payload, timeout, headers, logFn));
}
export function putJson(url: string, payload: any, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	return withWriteRetry(() => putJsonOnce(url, payload, timeout, headers, logFn));
}
export function deleteJson(url: string, timeout = 5000, headers?: Record<string, any>, logFn?: (entry: ApiLogEntry) => void) {
	return withWriteRetry(() => deleteJsonOnce(url, timeout, headers, logFn));
}
