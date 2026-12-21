import { loadBundleIndex, lookupBundle } from "./bundle-index";
import { coreArtifactExists, forgeboxEngineLocation, isValidCoreVersion, type CoreArtifactType } from "./core-downloads";
import { handleEcho } from "./echo";
import { loadConfig, type Config, type Env } from "./env";
import { proxyToLegacy } from "./fallback";

const NOTHING_TO_DO_UPDATE = JSON.stringify({
	type: "info",
	message: "Nothing to do, this update provider serves from the Maven repositories only.",
});

const NOTHING_TO_DO_EXTENSION = "Nothing to do, the extension listing is refreshed in the background";

const CORE_DOWNLOAD_ROUTES: Record<string, CoreArtifactType> = {
	download: "lco",
	core: "lco",
	loader: "jar",
	"loader-all": "jar",
	light: "light",
	zero: "zero",
	war: "war",
	express: "express",
};

function options204(): Response {
	return new Response(null, {
		status: 204,
		headers: {
			allow: "GET, HEAD, OPTIONS",
			"cache-control": "public, max-age=86400",
		},
	});
}

function redirectCacheControl(version: string, config: Config): string {
	const v = version.trim();
	const pinned = v.length > 0 && v.toLowerCase() !== "latest";
	const seconds = pinned ? config.downloadCacheSeconds : config.latestCacheSeconds;
	return "public, max-age=" + seconds;
}

function bundle404(bundleName: string, bundleVersion: string, method: string, config: Config): Response {
	const text = "No jar available for bundle " + bundleName + " in Version " + bundleVersion;
	return new Response(method === "HEAD" ? null : text, {
		status: 404,
		headers: {
			"content-type": "text/plain; charset=UTF-8",
			"cache-control": "public, max-age=" + config.notFoundCacheSeconds,
		},
	});
}

function core404(type: string, version: string, method: string, config: Config): Response {
	const text = "artifact " + type + " for version " + version + " does not exist";
	return new Response(method === "HEAD" ? null : text, {
		status: 404,
		headers: {
			"content-type": "text/plain; charset=UTF-8",
			"cache-control": "public, max-age=" + config.notFoundCacheSeconds,
		},
	});
}

function notFound404(method: string): Response {
	return new Response(method === "HEAD" ? null : "404 not found", {
		status: 404,
		headers: {
			"content-type": "text/plain; charset=UTF-8",
			"cache-control": "public, max-age=300",
		},
	});
}

function legacyDisabled503(route: string, method: string): Response {
	return new Response(
		method === "HEAD" ? null : "Legacy fallback is disabled and route [" + route + "] is not yet migrated to Cloudflare.",
		{
			status: 503,
			headers: {
				"content-type": "text/plain; charset=UTF-8",
				"cache-control": "no-store",
			},
		}
	);
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/**
 * Serves pre-generated static JSON from R2 if present (e.g. update/list.json).
 */
async function tryR2Json(env: Env, key: string, method: string, maxAgeSeconds = 300): Promise<Response | null> {
	const obj = await env.ARTIFACTS.get(key);
	if (!obj) return null;
	const headers = new Headers({
		"content-type": "application/json; charset=UTF-8",
		"cache-control": "public, max-age=" + maxAgeSeconds,
	});
	if (obj.httpEtag) headers.set("etag", obj.httpEtag);
	return new Response(method === "HEAD" ? null : obj.body, { status: 200, headers });
}

async function handleCoreDownload(
	type: CoreArtifactType,
	version: string,
	request: Request,
	url: URL,
	env: Env,
	config: Config
): Promise<Response> {
	if (request.method === "OPTIONS") return options204();
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
	}

	const trimmed = version.trim();
	if (!isValidCoreVersion(trimmed)) {
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, {
				reason: "core_not_found",
				route: "update/provider/" + type + "/{version}",
				version: trimmed,
			});
		}
		return core404(type, trimmed, request.method, config);
	}

	const { exists, url: targetUrl } = await coreArtifactExists(type, trimmed, env, config);
	if (!exists) {
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, {
				reason: "core_not_found",
				route: "update/provider/" + type + "/{version}",
				version: trimmed,
			});
		}
		return core404(type, trimmed, request.method, config);
	}

	return new Response(null, {
		status: 302,
		headers: {
			location: targetUrl,
			"cache-control": redirectCacheControl(trimmed, config),
		},
	});
}

async function handleBundleDownload(
	bundleName: string,
	bundleVersion: string,
	request: Request,
	url: URL,
	env: Env,
	config: Config
): Promise<Response> {
	if (request.method === "OPTIONS") return options204();
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
	}

	// Special case from UpdateProvider.cfc: download/lucee.core/{version} is the core .lco download
	if (bundleName.toLowerCase() === "lucee.core") {
		return handleCoreDownload("lco", bundleVersion, request, url, env, config);
	}

	const index = await loadBundleIndex(env, config);
	if (!index) {
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, {
				reason: "bundle_index_missing",
				route: "update/provider/download/{bundle}/{version}",
				bundle: bundleName,
				version: bundleVersion,
			});
		}
		return bundle404(bundleName, bundleVersion, request.method, config);
	}

	const result = lookupBundle(index, bundleName, bundleVersion);

	if (result.kind === "resolved") {
		const allowRedirectParam = url.searchParams.get("allowRedirect");
		const allowRedirect = allowRedirectParam === null || allowRedirectParam.trim().toLowerCase() !== "false";

		if (allowRedirect) {
			return new Response(null, {
				status: 302,
				headers: {
					location: result.url,
					"cache-control": redirectCacheControl(result.isLatest ? "latest" : bundleVersion, config),
				},
			});
		}

		// allowRedirect=false: stream the jar directly as 200
		const upstream = await fetch(result.url, {
			method: request.method === "HEAD" ? "HEAD" : "GET",
			redirect: "follow",
		});
		if (!upstream.ok) {
			return bundle404(bundleName, bundleVersion, request.method, config);
		}
		const fileName = result.url.split("/").pop() || bundleName + "-" + bundleVersion + ".jar";
		const headers = new Headers({
			"content-type": "application/x-zip-compressed",
			"content-disposition": 'attachment; filename="' + fileName + '"',
			"cache-control": "public, max-age=2592000",
		});
		const len = upstream.headers.get("content-length");
		if (len) headers.set("content-length", len);
		return new Response(request.method === "HEAD" ? null : upstream.body, {
			status: 200,
			headers,
		});
	}

	if (result.kind === "not-found") {
		// Known 404 from the frozen index: answer directly without touching Cloud Run
		return bundle404(bundleName, bundleVersion, request.method, config);
	}

	// pending-upload or unknown
	if (config.legacyFallbackEnabled) {
		return proxyToLegacy(request, url, config, {
			reason: result.kind === "pending-upload" ? "bundle_pending_upload" : "bundle_unknown",
			route: "update/provider/download/{bundle}/{version}",
			bundle: bundleName,
			version: bundleVersion,
		});
	}

	return bundle404(bundleName, bundleVersion, request.method, config);
}

async function handleUpdateProvider(
	segments: string[],
	request: Request,
	url: URL,
	env: Env,
	config: Config
): Promise<Response> {
	if (segments.length === 0) {
		return notFound404(request.method);
	}

	const actionRaw = segments[0];
	// Strip optional REST format suffix (.json, .wddx, .cfml) on single-segment endpoints
	const action = actionRaw.replace(/\.(json|wddx|cfml)$/i, "").toLowerCase();

	// 1. OSGi bundle download: /rest/update/provider/download/{bundle}/{version}[/]
	if (action === "download" && segments.length === 3) {
		const bundleName = safeDecode(segments[1]);
		const bundleVersion = safeDecode(segments[2]);
		return handleBundleDownload(bundleName, bundleVersion, request, url, env, config);
	}

	// 2. Core downloads: download/{v}, core/{v}, loader/{v}, loader-all/{v}, light/{v}, zero/{v}, war/{v}, express/{v}
	if (segments.length === 2 && Object.prototype.hasOwnProperty.call(CORE_DOWNLOAD_ROUTES, action)) {
		const coreType = CORE_DOWNLOAD_ROUTES[action];
		const version = safeDecode(segments[1]);
		return handleCoreDownload(coreType, version, request, url, env, config);
	}

	// 3. ForgeBox engine redirect: /rest/update/provider/forgebox/{version}
	if (action === "forgebox" && segments.length === 2) {
		if (request.method === "OPTIONS") return options204();
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
		}
		const version = safeDecode(segments[1]);
		const lightParam = (url.searchParams.get("light") ?? "").trim().toLowerCase();
		const light = lightParam === "true" || lightParam === "1";
		const location = forgeboxEngineLocation(version, light, config);
		if (!location) {
			const text = "version [" + version + "] is not a Lucee version";
			return new Response(request.method === "HEAD" ? null : text, {
				status: 404,
				headers: {
					"content-type": "text/plain; charset=UTF-8",
					"cache-control": "public, max-age=" + config.notFoundCacheSeconds,
				},
			});
		}
		return new Response(null, {
			status: 302,
			headers: {
				location,
				"cache-control": "public, max-age=" + config.downloadCacheSeconds,
			},
		});
	}

	// 4. Droppable / deprecated / no-op routes (class d) — handled natively
	if (action === "expresstemplates" && segments.length === 1) {
		const text =
			"The list of the express templates is not available, this update provider serves from the Maven repositories only (STORAGE=maven), without S3.";
		return new Response(request.method === "HEAD" ? null : text, {
			status: 501,
			headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "public, max-age=86400" },
		});
	}

	if (action === "list-missing" && segments.length === 1) {
		return new Response(request.method === "HEAD" ? null : "{}", {
			status: 200,
			headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "public, max-age=300" },
		});
	}

	if ((action === "buildlatest" || action === "reset") && segments.length === 1) {
		return new Response(request.method === "HEAD" ? null : NOTHING_TO_DO_UPDATE, {
			status: 200,
			headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	if (action === "cleanupforgeboxsnapshots" && segments.length === 1 && (request.method === "GET" || request.method === "POST")) {
		return new Response(NOTHING_TO_DO_UPDATE, {
			status: 200,
			headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	if (action === "get" && segments.length === 2) {
		return new Response(request.method === "HEAD" ? null : "Deprecated debug endpoint", {
			status: 501,
			headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	// 5. Echo routes (used by Lucee core HTTP tests) — handled natively
	if (
		segments.length === 1 &&
		((action === "echoget" && request.method === "GET") ||
			(action === "echopost" && request.method === "POST") ||
			(action === "echoput" && request.method === "PUT") ||
			(action === "echodelete" && request.method === "DELETE"))
	) {
		return handleEcho(request, url);
	}

	// 6. Pre-generated static JSON routes (class a) — serve from R2 when available, else fallback
	if (action === "list" && segments.length === 1) {
		const extended = (url.searchParams.get("extended") ?? "").trim().toLowerCase() === "true";
		const r2Res = await tryR2Json(env, extended ? "update/list-extended.json" : "update/list.json", request.method, 300);
		if (r2Res) return r2Res;
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: "update/provider/list" });
		}
		return legacyDisabled503("update/provider/list", request.method);
	}

	if (action === "changeloglastupdated" && segments.length === 1) {
		const r2Res = await tryR2Json(env, "update/changelog-last-updated.json", request.method, 300);
		if (r2Res) return r2Res;
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: "update/provider/changelogLastUpdated" });
		}
		return legacyDisabled503("update/provider/changelogLastUpdated", request.method);
	}

	if (action === "getdate" && segments.length === 2) {
		const version = safeDecode(segments[1]);
		const datesObj = await env.ARTIFACTS.get("update/release-dates.json");
		if (datesObj) {
			const dates = (await datesObj.json()) as Record<string, string>;
			const found = dates[version];
			if (found) {
				return new Response(request.method === "HEAD" ? null : JSON.stringify(found), {
					status: 200,
					headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "public, max-age=86400" },
				});
			}
			return new Response(request.method === "HEAD" ? null : "Version " + version + " not found", {
				status: 404,
				headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "public, max-age=" + config.notFoundCacheSeconds },
			});
		}
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, {
				reason: "route_on_legacy",
				route: "update/provider/getdate/{version}",
				version,
			});
		}
		return legacyDisabled503("update/provider/getdate/{version}", request.method);
	}

	// 7. Dynamic routes (class c) & dependency builders — fallback to Cloud Run during cutover
	const dynamicRoutes: Array<{ match: boolean; name: string; optionsAllowed?: boolean }> = [
		{ match: action === "info" && segments.length === 2, name: "update/provider/info/{version}" },
		{ match: action === "update-for" && segments.length === 2, name: "update/provider/update-for/{version}" },
		{ match: action === "changelog" && segments.length === 3, name: "update/provider/changelog/{from}/{to}" },
		{ match: action === "changelogdetailed" && segments.length === 3, name: "update/provider/changelogDetailed/{from}/{to}" },
		{ match: action === "latest" && segments.length === 5, name: "update/provider/latest/{version}/{type}/{distribution}/{format}", optionsAllowed: true },
		{ match: action === "dependencies" && segments.length === 2, name: "update/provider/dependencies/{version}", optionsAllowed: true },
		{ match: action === "dependencies-read" && segments.length === 2, name: "update/provider/dependencies-read/{version}" },
	];

	for (const dr of dynamicRoutes) {
		if (dr.match) {
			if (dr.optionsAllowed && request.method === "OPTIONS") return options204();
			if (config.legacyFallbackEnabled) {
				return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: dr.name });
			}
			return legacyDisabled503(dr.name, request.method);
		}
	}

	return notFound404(request.method);
}

async function handleExtensionProvider(
	segments: string[],
	request: Request,
	url: URL,
	config: Config
): Promise<Response> {
	if (segments.length === 0) {
		return notFound404(request.method);
	}

	const action = segments[0].replace(/\.(json|wddx|cfml)$/i, "").toLowerCase();

	// Droppable no-op routes (class d) — handled natively
	if ((action === "updatecache" || action === "reset") && segments.length === 1) {
		return new Response(request.method === "HEAD" ? null : NOTHING_TO_DO_EXTENSION, {
			status: 200,
			headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
		});
	}

	// Extension provider info / detail / downloads — fallback to Cloud Run during cutover
	if (action === "info" && segments.length === 1) {
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: "extension/provider/info" });
		}
		return legacyDisabled503("extension/provider/info", request.method);
	}

	if (action === "info" && segments.length === 2) {
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: "extension/provider/info/{id}" });
		}
		return legacyDisabled503("extension/provider/info/{id}", request.method);
	}

	if ((action === "full" || action === "trial") && segments.length === 2) {
		if (request.method === "OPTIONS") return options204();
		const routeName = "extension/provider/" + action + "/{id}";
		if (config.legacyFallbackEnabled) {
			return proxyToLegacy(request, url, config, { reason: "route_on_legacy", route: routeName });
		}
		return legacyDisabled503(routeName, request.method);
	}

	return notFound404(request.method);
}

export default {
	async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const config = loadConfig(env);
		const path = url.pathname;
		const lowerPath = path.toLowerCase();

		// Static root & index.cfm
		if (lowerPath === "/" || lowerPath === "/index.cfm") {
			return new Response(request.method === "HEAD" ? null : "Lucee Extension Provider", {
				status: 200,
				headers: {
					"content-type": "text/plain; charset=UTF-8",
					"cache-control": "public, max-age=3600",
				},
			});
		}

		// Static robots.txt
		if (lowerPath === "/robots.txt") {
			return new Response(request.method === "HEAD" ? null : "User-agent: *\nDisallow: /\n", {
				status: 200,
				headers: {
					"content-type": "text/plain; charset=UTF-8",
					"cache-control": "public, max-age=86400",
				},
			});
		}

		// Static images served from Worker assets (public/)
		if (
			lowerPath === "/extension-provider.png" ||
			lowerPath === "/extension/extension-provider.png" ||
			lowerPath === "/favicon.ico"
		) {
			if (env.ASSETS) {
				const assetRes = await env.ASSETS.fetch(request);
				if (assetRes.ok) return assetRes;
			}
			return notFound404(request.method);
		}

		// Lightweight operational probes (no Cloud Run needed)
		if (lowerPath === "/healthcheck" || lowerPath === "/healthcheck/") {
			return new Response(request.method === "HEAD" ? null : "OK", {
				status: 200,
				headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
			});
		}
		if (lowerPath === "/ready" || lowerPath === "/ready/") {
			return new Response(request.method === "HEAD" ? null : "READY", {
				status: 200,
				headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
			});
		}
		if (lowerPath === "/warmup" || lowerPath === "/warmup/") {
			return new Response(request.method === "HEAD" ? null : "warming", {
				status: 200,
				headers: { "content-type": "text/plain; charset=UTF-8", "cache-control": "no-store" },
			});
		}

		// Legacy /download/?type=... is gone (404)
		if (lowerPath === "/download" || lowerPath.startsWith("/download/")) {
			return notFound404(request.method);
		}

		// REST API: /rest/update/provider/* and /rest/extension/provider/*
		const trimmedPath = path.replace(/^\/+|\/+$/g, "");
		const parts = trimmedPath ? trimmedPath.split("/") : [];

		if (parts.length >= 3 && parts[0].toLowerCase() === "rest") {
			const service = parts[1].toLowerCase();
			const sub = parts[2].toLowerCase();
			const restSegments = parts.slice(3);

			if (service === "update" && sub === "provider") {
				return handleUpdateProvider(restSegments, request, url, env, config);
			}
			if (service === "extension" && sub === "provider") {
				return handleExtensionProvider(restSegments, request, url, config);
			}
		}

		return notFound404(request.method);
	},
};
