import type { Config } from "./env";

export interface FallbackContext {
	reason: "bundle_unknown" | "bundle_pending_upload" | "bundle_index_missing" | "core_not_found" | "route_on_legacy";
	route: string;
	bundle?: string;
	version?: string;
}

export interface LegacyFallbackLog {
	event: "legacy_fallback";
	hostname: string;
	method: string;
	path: string;
	reason: FallbackContext["reason"];
	route: string;
	bundle?: string;
	version?: string;
	upstreamStatus: number;
}

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
	"cf-connecting-ip",
	"cf-ipcountry",
	"cf-ray",
	"cf-visitor",
]);

/**
 * Proxies a request to LEGACY_FALLBACK_ORIGIN (e.g. https://lucee-update-712327080957.europe-west1.run.app) and emits a
 * structured JSON log entry (never logging query strings, which may contain security keys).
 */
export async function proxyToLegacy(
	request: Request,
	url: URL,
	config: Config,
	context: FallbackContext
): Promise<Response> {
	let targetOrigin: URL;
	try {
		targetOrigin = new URL(config.legacyFallbackOrigin);
	} catch {
		return new Response("Invalid LEGACY_FALLBACK_ORIGIN", {
			status: 502,
			headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	// Guard against proxy loops
	const targetHost = targetOrigin.hostname.toLowerCase();
	if (targetHost === url.hostname.toLowerCase() || config.servedHosts.has(targetHost)) {
		console.error(
			JSON.stringify({
				event: "legacy_fallback_loop_blocked",
				hostname: url.hostname,
				path: url.pathname,
				targetHost,
			})
		);
		return new Response("Legacy fallback loop detected", {
			status: 502,
			headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	const upstreamUrl = config.legacyFallbackOrigin + url.pathname + url.search;
	const headers = new Headers();
	for (const [k, v] of request.headers.entries()) {
		if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
			headers.set(k, v);
		}
	}
	headers.set("x-forwarded-host", url.hostname);
	headers.set("x-forwarded-proto", url.protocol.replace(":", ""));

	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	const upstreamRes = await fetch(upstreamUrl, {
		method: request.method,
		headers,
		body: hasBody ? request.body : undefined,
		redirect: "manual",
	});

	// Structured log for monitoring fallback traffic — intentionally omits url.search!
	const logEntry: LegacyFallbackLog = {
		event: "legacy_fallback",
		hostname: url.hostname,
		method: request.method,
		path: url.pathname,
		reason: context.reason,
		route: context.route,
		...(context.bundle !== undefined ? { bundle: context.bundle } : {}),
		...(context.version !== undefined ? { version: context.version } : {}),
		upstreamStatus: upstreamRes.status,
	};
	console.log(JSON.stringify(logEntry));

	const resHeaders = new Headers(upstreamRes.headers);
	resHeaders.set("x-lucee-worker-fallback", context.reason);

	return new Response(request.method === "HEAD" ? null : upstreamRes.body, {
		status: upstreamRes.status,
		statusText: upstreamRes.statusText,
		headers: resHeaders,
	});
}
