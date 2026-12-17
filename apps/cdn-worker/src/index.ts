// Lucee CDN worker: serves the URL space of the legacy download distribution (bucket keys
// such as lucee-light-6.2.0.321.jar, 6.2.0.321.lco or org/lucee/...) from the R2 bucket it
// shares with the Maven bridge. org/lucee maven-metadata.xml and directory listings come from the
// Maven bridge, which builds them from R2. With S3_FALLBACK (default on) R2 misses are read from
// the S3 bucket and stored in R2; with S3_FALLBACK=false the worker answers from R2 only.
import { fetchAndFill, serveFromR2 } from "../../maven-bridge-worker/src/r2";
import { ROOT_LISTING_KEY, loadConfig, type CdnConfig } from "./config";
import type { Env } from "./env";
import { urlExists } from "./existence";
import { planFor, type KeyPlan } from "./keys";
import { ruleFor } from "./rules";
import { BucketUpstream, HOP_HEADER, USER_AGENT, fetchRootListing } from "./upstream";

const XML = "application/xml";
const ROOT_LISTING_TTL_SECONDS = 3600;
const CACHE_ORIGIN = "https://lucee-cdn.internal/";
/** headers of an upstream answer that are passed on */
const PASS_HEADERS = ["content-type", "content-length", "etag", "last-modified", "accept-ranges", "content-range"];
/** request headers passed to the upstream on a pass-through */
const FORWARD_HEADERS = ["range", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since"];

/** content types the bucket has for files in its root, by extension */
const ROOT_TYPES: Record<string, string> = {
	jar: "application/zip",
	lco: "application/zip",
	war: "application/zip",
	zip: "application/zip",
	exe: "application/x-msdownload; format=pe64",
	run: "application/x-executable",
	lex: "application/octet-stream",
	sha256: "text/plain",
	sha512: "text/plain",
	sha1: "text/plain",
	md5: "text/plain",
	txt: "text/plain",
	json: "text/plain",
	xml: "application/xml"
};

function xmlEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** the bucket's answer for a key it does not have */
export function noSuchKey(key: string, method: string): Response {
	const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${xmlEscape(key)}</Key></Error>`;
	return new Response(method === "HEAD" ? null : body, { status: 404, headers: { "content-type": XML } });
}

function redirect(status: number, location: string, cacheControl: string): Response {
	return new Response(null, { status, headers: { location, "cache-control": cacheControl, "content-length": "0" } });
}

/** sets the content type the bucket has for a file in its root (a stored Maven-layout object has the Maven type) */
function withRootType(res: Response, key: string): Response {
	if (key.includes("/")) return res;
	const type = ROOT_TYPES[(key.split(".").pop() ?? "").toLowerCase()];
	if (!type) return res;
	const out = new Response(res.body, res);
	out.headers.set("content-type", type);
	return out;
}

function sanitized(res: Response, method: string): Response {
	const headers = new Headers();
	for (const name of PASS_HEADERS) {
		const value = res.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	return new Response(method === "HEAD" ? null : res.body, { status: res.status, headers });
}

function cache(): Cache {
	return (caches as unknown as { default: Cache }).default;
}

function cacheKeyOf(kind: string, key: string): Request {
	return new Request(CACHE_ORIGIN + kind + "/" + encodeURIComponent(key));
}

async function rememberMissing(config: CdnConfig, key: string): Promise<void> {
	if (config.negativeTtlSeconds <= 0) return;
	await cache().put(cacheKeyOf("missing", key), new Response("", { headers: { "cache-control": `max-age=${config.negativeTtlSeconds}` } }));
}

async function isKnownMissing(config: CdnConfig, key: string): Promise<boolean> {
	if (config.negativeTtlSeconds <= 0) return false;
	return (await cache().match(cacheKeyOf("missing", key))) !== undefined;
}

async function rootListing(config: CdnConfig, env: Env, request: Request, ctx: ExecutionContext): Promise<Response> {
	// the copy of the listing in R2 first (the bucket root no longer changes), else the live S3 listing
	const copy = await env.ARTIFACTS.get(ROOT_LISTING_KEY);
	if (copy) return new Response(request.method === "HEAD" ? null : copy.body, { status: 200, headers: { "content-type": XML } });
	if (!config.s3Fallback) return new Response(null, { status: 502 });
	const cacheKey = cacheKeyOf("listing", "/");
	let res = await cache().match(cacheKey);
	if (!res) {
		const fresh = await fetchRootListing(config);
		if (!fresh) return new Response(null, { status: 502 });
		const body = await fresh.text();
		res = new Response(body, { status: 200, headers: { "content-type": XML } });
		const stored = new Response(body, { status: 200, headers: { "content-type": XML, "cache-control": "max-age=" + ROOT_LISTING_TTL_SECONDS } });
		ctx.waitUntil(cache().put(cacheKey, stored));
	}
	return new Response(request.method === "HEAD" ? null : res.body, { status: 200, headers: { "content-type": XML } });
}

/**
 * Bridge path of a key the Maven bridge generates from R2: org/lucee/.../maven-metadata.xml (+ checksums)
 * and the directory listings (org/lucee/.../ and org/lucee/.../index.html); undefined for anything else.
 */
export function bridgePathFor(key: string): string | undefined {
	if (!key.startsWith("org/lucee/")) return undefined;
	if (key.endsWith("/")) return key;
	const name = key.split("/").pop() ?? "";
	const lower = name.toLowerCase();
	if (lower === "index.html") return key.slice(0, key.length - name.length);
	if (lower.startsWith("maven-metadata")) return key;
	return undefined;
}

/** org/lucee metadata and listings from the Maven bridge (built from R2); S3 only as the fallback */
async function fromBridge(config: CdnConfig, upstream: BucketUpstream, key: string, bridgePath: string, request: Request, ctx: ExecutionContext): Promise<Response> {
	const plain = request.method === "GET" && !FORWARD_HEADERS.some((h) => request.headers.has(h));
	const cacheKey = cacheKeyOf("bridge", key);
	if (plain && config.passthroughTtlSeconds > 0) {
		const hit = await cache().match(cacheKey);
		if (hit) {
			const out = new Response(hit.body, hit);
			out.headers.delete("cache-control");
			return out;
		}
	}
	let failed = false;
	if (config.mavenBridgeUrl.length) {
		try {
			const res = await fetch(config.mavenBridgeUrl + bridgePath, {
				method: request.method === "HEAD" ? "HEAD" : "GET",
				redirect: "manual",
				headers: { "user-agent": USER_AGENT },
				signal: AbortSignal.timeout(config.timeoutSeconds * 1000)
			});
			if (res.status === 200) {
				const body = request.method === "HEAD" ? null : await res.arrayBuffer();
				const headers = new Headers({ "content-type": res.headers.get("content-type") ?? (key.endsWith(".xml") ? XML : "text/plain") });
				if (body) headers.set("content-length", String(body.byteLength));
				if (plain && body && config.passthroughTtlSeconds > 0) {
					const toCache = new Response(body.slice(0), { status: 200, headers: new Headers(headers) });
					toCache.headers.set("cache-control", "max-age=" + config.passthroughTtlSeconds);
					ctx.waitUntil(cache().put(cacheKey, toCache));
				}
				return new Response(body, { status: 200, headers });
			}
			await res.body?.cancel();
			failed = res.status !== 404;
			if (failed) console.warn("lucee-cdn bridge [" + bridgePath + "] HTTP " + res.status);
		} catch (e) {
			failed = true;
			console.warn("lucee-cdn bridge [" + bridgePath + "] failed", e);
		}
	}
	if (config.s3Fallback) return passThrough(config, upstream, key, request, ctx);
	return failed ? new Response(null, { status: 502 }) : noSuchKey(key, request.method);
}

/** a file without a version (robots.txt, ...): its copy in R2 under the same key, else (fallback) from S3 */
async function unversionedFile(config: CdnConfig, env: Env, upstream: BucketUpstream, key: string, request: Request, ctx: ExecutionContext): Promise<Response> {
	if (!key.endsWith("/")) {
		const hit = await serveFromR2(env.ARTIFACTS, key, request);
		if (hit) return withRootType(hit, key);
	}
	if (config.s3Fallback) return passThrough(config, upstream, key, request, ctx);
	return noSuchKey(key, request.method);
}

/** a file that can change: from the upstream every time, cached for a few minutes (plain GETs only) */
async function passThrough(config: CdnConfig, upstream: BucketUpstream, key: string, request: Request, ctx: ExecutionContext): Promise<Response> {
	const plain = request.method === "GET" && !FORWARD_HEADERS.some((h) => request.headers.has(h));
	const cacheKey = cacheKeyOf("file", key);
	if (plain && config.passthroughTtlSeconds > 0) {
		const hit = await cache().match(cacheKey);
		if (hit) {
			// the cache lifetime is this worker's, not part of the answer
			const out = new Response(hit.body, hit);
			out.headers.delete("cache-control");
			return out;
		}
	}
	const out = await passThroughNoCache(upstream, key, request);
	if (plain && out.status === 200 && config.passthroughTtlSeconds > 0) {
		const copy = out.clone();
		const stored = new Response(copy.body, copy);
		stored.headers.set("cache-control", `max-age=${config.passthroughTtlSeconds}`);
		ctx.waitUntil(cache().put(cacheKey, stored));
	}
	return out;
}

async function storedFile(config: CdnConfig, env: Env, upstream: BucketUpstream, plan: KeyPlan, request: Request, ctx: ExecutionContext): Promise<Response> {
	for (const candidate of plan.readKeys) {
		const hit = await serveFromR2(env.ARTIFACTS, candidate, request);
		if (hit) return withRootType(hit, plan.sourceKey);
	}
	if (await isKnownMissing(config, plan.sourceKey)) return noSuchKey(plan.sourceKey, request.method);
	// R2 only: what R2 does not have is missing
	if (!config.s3Fallback) return noSuchKey(plan.sourceKey, request.method);

	if (config.fill && request.method === "GET") {
		const filled = await fetchAndFill(env.ARTIFACTS, plan.writeKey, upstream.urlOf(plan.sourceKey), (p) => ctx.waitUntil(p), {
			timeoutSeconds: config.timeoutSeconds,
			userAgent: USER_AGENT,
			streamMaxBytes: config.streamMaxBytes,
			request,
			upstream
		});
		if (filled) {
			console.log(`lucee-cdn stored [${plan.sourceKey}] as [${plan.writeKey}]`);
			return withRootType(filled, plan.sourceKey);
		}
	}
	// HEAD, fill off, or the fill did not get the file: answer from the upstream directly
	const res = await passThroughNoCache(upstream, plan.sourceKey, request);
	if (res.status === 404) ctx.waitUntil(rememberMissing(config, plan.sourceKey));
	return res;
}

async function passThroughNoCache(upstream: BucketUpstream, key: string, request: Request): Promise<Response> {
	const headers: Record<string, string> = {};
	for (const name of FORWARD_HEADERS) {
		const value = request.headers.get(name);
		if (value !== null) headers[name] = value;
	}
	const { response } = await upstream.fetch(upstream.urlOf(key), { method: request.method, headers });
	if (response.status === 404) {
		await response.body?.cancel();
		return noSuchKey(key, request.method);
	}
	if (response.status >= 500 || response.status === 403) {
		await response.body?.cancel();
		return new Response(null, { status: 502 });
	}
	return withRootType(sanitized(response, request.method), key);
}

export async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.headers.has(HOP_HEADER)) {
		console.error(`lucee-cdn refused a request that came from a lucee-cdn worker (loop): ${request.url}`);
		return new Response("Loop detected", { status: 508 });
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method not allowed", { status: 403, headers: { "content-type": "text/html" } });
	}
	const url = new URL(request.url);
	const config = loadConfig(env, url.hostname);
	// the query string is ignored, like on the legacy distribution
	const rawPath = url.pathname.replace(/^\//, "");
	let key: string;
	try {
		key = decodeURIComponent(rawPath);
	} catch {
		return noSuchKey(rawPath, request.method);
	}
	if (!key.length) return rootListing(config, env, request, ctx);

	const rule = ruleFor(config, rawPath, key);
	if (rule.kind === "redirect") return redirect(rule.status, rule.location, rule.cacheControl);
	if (rule.kind === "redirect-if-exists" && (await urlExists(rule.location))) return redirect(302, rule.location, rule.cacheControl);

	const upstream = new BucketUpstream(config);
	const bridgePath = bridgePathFor(key);
	if (bridgePath !== undefined) return fromBridge(config, upstream, key, bridgePath, request, ctx);
	const plan = planFor(key, config.snapshotPrefix);
	if (!plan.storable) return unversionedFile(config, env, upstream, key, request, ctx);
	return storedFile(config, env, upstream, plan, request, ctx);
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		try {
			return await handle(request, env, ctx);
		} catch (e) {
			console.error(`lucee-cdn ${request.method} ${request.url} failed`, e);
			return new Response(null, { status: 502 });
		}
	}
} satisfies ExportedHandler<Env>;
