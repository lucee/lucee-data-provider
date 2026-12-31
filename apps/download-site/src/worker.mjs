// download.lucee.org Worker. Static files (public/) are served by Workers static assets before this
// script runs; the script only answers the paths that are not files:
//   /index.cfm, /versions.cfm, /extension.cfm, /changelog.cfm, /lucli.cfm   the static page, query string kept
//   /download.cfm        302 to a core file or an extension .lex (from the JSON in R2); deprecated, kept for external clients
//   /versionlinks.cfm    HTML fragment with the download links of one core version
//   /data/<key>          the index files in R2 (binding DATA)
//   /healthcheck[/]      OK
import { findCore, coreLinks, versionType, versionLinksHtml, latestDisplayVersion, extensionLexUrl } from "../public/js/lib.mjs";
import { handleCustomJarRequest } from "./custom-jar.mjs";

// extensionless asset paths: with html_handling "auto-trailing-slash" a request for /x.html is redirected to /x
const PAGES = {
	"/index.cfm": "/",
	"/versions.cfm": "/versions",
	"/extension.cfm": "/extension",
	"/changelog.cfm": "/changelog",
	"/lucli.cfm": "/lucli",
	"/customize.cfm": "/customize"
};

const DATA_KEY = /^[A-Za-z0-9][A-Za-z0-9._\/-]*\.(json|png)$/;
const GROUP = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function text(body, status = 200, headers = {}) {
	return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });
}

function redirect(url, headers = {}) {
	return new Response(null, { status: 302, headers: { location: url, "cache-control": "public, max-age=300", ...headers } });
}

// /download.cfm is kept for external clients only: every response says it is deprecated (RFC 9745).
// No Sunset header: there is no removal date.
export const DEPRECATION_HEADERS = {
	"deprecation": "@1796860800", // 2026-12-10
	"link": '<https://download.lucee.org/>; rel="deprecation"'
};

/** JSON from R2, null when missing; cached in the isolate for a minute */
const memo = new Map();
export async function readData(env, key, ttlMs = 60_000) {
	const hit = memo.get(key);
	if (hit && Date.now() - hit.at < ttlMs) return hit.value;
	const obj = await env.DATA.get(key);
	const value = obj ? await obj.json() : null;
	memo.set(key, { at: Date.now(), value });
	return value;
}

async function serveData(env, request, key) {
	if (!DATA_KEY.test(key) || key.includes("..")) return text("Not Found", 404);
	const obj = await env.DATA.get(key, { onlyIf: request.headers });
	if (!obj) return text("Not Found", 404);
	const headers = new Headers();
	obj.writeHttpMetadata(headers);
	headers.set("etag", obj.httpEtag);
	headers.set("access-control-allow-origin", "*");
	headers.set("x-content-type-options", "nosniff");
	// logos never change their content under the same key often; JSON is refreshed by the index job
	headers.set("cache-control", key.endsWith(".png") ? "public, max-age=86400" : "public, max-age=60, stale-while-revalidate=600");
	if (!("body" in obj) || obj.body === undefined) return new Response(null, { status: 304, headers });
	return new Response(obj.body, { headers });
}

export async function downloadTarget(env, params) {
	const version = params.get("version") ?? "";
	const type = params.get("type") ?? "";
	const groupId = params.get("groupId") ?? "";
	const artifactId = params.get("artifactId") ?? "";
	// core file
	if (version && type && (!artifactId || artifactId === "lucee")) {
		const entry = findCore(await readData(env, "core.json"), version);
		const url = entry ? coreLinks(entry)[type] : "";
		return url ? { url } : { status: 404, body: "Download URL not available." };
	}
	if (!groupId || !artifactId) return { status: 400, body: "Missing parameters." };
	if (!GROUP.test(groupId) || !GROUP.test(artifactId)) return { status: 400, body: "Missing parameters." };
	const ext = await readData(env, `extensions/${groupId}/${artifactId}.json`);
	let v = version;
	if (!v && ext) v = latestDisplayVersion(ext.versions.map((e) => e.v));
	if (!v) return { status: 404, body: "No version available." };
	let entry = ext?.versions?.find((e) => e.v === v);
	// an unlisted release keeps the maven.lucee-services.com link; an unlisted snapshot has no stable URL
	if (!entry) {
		if (versionType(v) === "snapshot") return { status: 404, body: "Download URL not available." };
		entry = { v };
	}
	const url = extensionLexUrl(groupId, artifactId, entry);
	return url ? { url } : { status: 404, body: "Download URL not available." };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const path = url.pathname;
		if (request.method !== "GET" && request.method !== "HEAD") return text("Method Not Allowed", 405, { allow: "GET, HEAD" });

		if (PAGES[path.toLowerCase()]) {
			const page = new URL(PAGES[path.toLowerCase()], url);
			const res = await env.ASSETS.fetch(new Request(page, request));
			return new Response(res.body, res);
		}
		if (path.startsWith("/data/")) return serveData(env, request, path.slice(6));
		if (path === "/api/custom-jar" || path === "/api/custom-jar.sha256" || path === "/api/custom-jar/recipe") {
			return handleCustomJarRequest(request, env, readData);
		}
		switch (path.toLowerCase()) {
			case "/download.cfm": {
				const t = await downloadTarget(env, url.searchParams);
				return t.url ? redirect(t.url, DEPRECATION_HEADERS) : text(t.body, t.status, DEPRECATION_HEADERS);
			}
			case "/versionlinks.cfm": {
				const v = url.searchParams.get("version") ?? "";
				if (!v) return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
				const entry = findCore(await readData(env, "core.json"), v);
				const html = entry ? versionLinksHtml(entry) : '<div class="dl-links"></div>';
				return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
			}
			case "/healthcheck":
			case "/healthcheck/":
				return text("OK");
			case "/changelog":
			case "/changelog/":
				return Response.redirect(new URL("/versions.cfm", url), 302);
		}
		const notFound = await env.ASSETS.fetch(new Request(new URL("/404", url), request));
		return new Response(notFound.body, { status: 404, headers: notFound.headers });
	}
};
