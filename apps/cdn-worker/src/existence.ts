// "Does this URL exist" for the conditional redirects (Maven Central, GitHub Releases),
// cached in the Cache API: hits for a day, misses for an hour.
const HIT_TTL_SECONDS = 86400;
const MISS_TTL_SECONDS = 3600;
const CACHE_ORIGIN = "https://lucee-cdn.internal/exists/";

/** results of this isolate, on top of the Cache API */
const memory = new Map<string, { exists: boolean; until: number }>();

export function resetExistenceCache(): void {
	memory.clear();
}

export async function urlExists(url: string, timeoutSeconds = 10): Promise<boolean> {
	const now = Date.now();
	const known = memory.get(url);
	if (known && known.until > now) return known.exists;

	const cacheKey = new Request(CACHE_ORIGIN + encodeURIComponent(url));
	const cache = (caches as unknown as { default: Cache }).default;
	const cached = await cache.match(cacheKey);
	if (cached) {
		const exists = (await cached.text()) === "1";
		memory.set(url, { exists, until: now + 60_000 });
		return exists;
	}

	let exists = false;
	let definite = true;
	try {
		const res = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(timeoutSeconds * 1000) });
		exists = res.status === 200;
		// only a clean "missing" is remembered; errors are asked again next time
		definite = exists || res.status === 404;
	} catch (e) {
		console.warn(`lucee-cdn HEAD [${url}] failed`, e);
		definite = false;
	}
	if (definite) {
		const ttl = exists ? HIT_TTL_SECONDS : MISS_TTL_SECONDS;
		memory.set(url, { exists, until: now + Math.min(ttl, 600) * 1000 });
		await cache.put(cacheKey, new Response(exists ? "1" : "0", { headers: { "cache-control": `max-age=${ttl}` } }));
	}
	return exists;
}
