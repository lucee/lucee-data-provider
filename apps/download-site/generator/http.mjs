// Small HTTP helpers for the index generator: timeouts, retries, bounded concurrency, request counter.

export const USER_AGENT = "lucee-download-index (+https://github.com/lucee/lucee-data-provider)";

export const stats = { requests: 0, failures: 0 };

/** fetch with timeout and retries on network errors and 5xx/429; returns the Response */
export async function http(url, init = {}, { timeoutMs = 30000, tries = 3 } = {}) {
	let last;
	for (let i = 0; i < tries; i++) {
		stats.requests++;
		try {
			const res = await fetch(url, {
				...init,
				headers: { "user-agent": USER_AGENT, ...(init.headers ?? {}) },
				signal: AbortSignal.timeout(timeoutMs)
			});
			if (res.status < 500 && res.status !== 429) return res;
			last = new Error(`HTTP ${res.status} ${url}`);
			await res.body?.cancel();
		} catch (e) {
			last = e;
		}
		await new Promise((r) => setTimeout(r, 500 * 2 ** i));
	}
	stats.failures++;
	throw last;
}

/** text of a 200 answer, null for 404, throws otherwise */
export async function getText(url, init) {
	const res = await http(url, init);
	if (res.status === 404 || res.status === 410) { await res.body?.cancel(); return null; }
	if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status} ${url}`); }
	return res.text();
}

export async function getJson(url, init) {
	const t = await getText(url, init);
	return t == null ? null : JSON.parse(t);
}

/**
 * Does a file exist? HEAD, redirects followed. { exists, lastModified } ; a definitive 404/410 is
 * { exists:false }, anything else (5xx after retries, timeout) throws so the caller does not cache it.
 */
export async function head(url) {
	const res = await http(url, { method: "HEAD", redirect: "follow" });
	await res.body?.cancel();
	if (res.ok) return { exists: true, lastModified: res.headers.get("last-modified") || "" };
	if (res.status === 404 || res.status === 410 || res.status === 403) return { exists: false };
	throw new Error(`HEAD ${url}: HTTP ${res.status}`);
}

/** map with at most `limit` promises in flight, keeps order */
export async function pool(items, limit, fn) {
	const out = new Array(items.length);
	let next = 0;
	async function worker() {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i], i);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

const ZURICH = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit" });

/** "Wed, 09 Dec 2026 01:58:07 GMT" or "20261209015611" -> "2026-12-09", "" when unknown */
export function isoDate(v) {
	if (!v) return "";
	const s = String(v).trim();
	if (/^\d{8}/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
	const d = new Date(s);
	// dates are shown as the project's local date (Europe/Zurich), as the current site does
	return Number.isNaN(d.getTime()) ? "" : ZURICH.format(d);
}
