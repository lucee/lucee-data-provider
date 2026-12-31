// Cloudflare Worker handler for Lucee 9 custom JAR builds (/api/custom-jar, .sha256, /recipe).
// Validates every version and extension strictly against the R2 catalog (core.json, extensions.json),
// fetches artifacts only from allowlisted origins, rewrites the JAR without recompression,
// and caches both the .jar and .sha256 in R2 keyed by content hash of the canonical recipe.

import { coreLinks, extensionLexUrl, versionType, compareFull } from "../public/js/lib.mjs";
import {
	PRESETS,
	MAX_EXTENSIONS,
	MAX_TOTAL_BYTES,
	resolveCoreEntry,
	resolveExtensionRef,
	parseExtParam,
	sortExtensions,
	canonicalRecipeString,
	buildPinnedQuery,
	buildPermalink,
	buildCfConfigSnippet,
	buildCurlSnippet,
	customJarFilename
} from "../public/js/customize-lib.mjs";
import {
	Sha256,
	buildCustomJar,
	partsToStream,
	uploadPartsToR2
} from "./jar-builder.mjs";

const UTF8_ENC = new TextEncoder();

export const ALLOWED_ARTIFACT_PREFIXES = [
	"https://github.com/lucee/Lucee/releases/download/",
	"https://repo1.maven.org/maven2/",
	"https://maven.lucee-services.com/",
	"https://central.sonatype.com/repository/maven-snapshots/"
];

export function isAllowedArtifactUrl(url) {
	return typeof url === "string" && ALLOWED_ARTIFACT_PREFIXES.some((p) => url.startsWith(p));
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(data, null, 2), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"access-control-allow-origin": "*",
			"x-content-type-options": "nosniff",
			...extraHeaders
		}
	});
}

function errorResponse(message, status = 400, extraHeaders = {}) {
	return jsonResponse({ error: message }, status, { "cache-control": "no-store", ...extraHeaders });
}

function sha256Text(str) {
	return new Sha256().update(UTF8_ENC.encode(str)).hex();
}

function pickExtensionVersion(extDetail, requestedVersion, allowPrerelease) {
	const versions = (extDetail?.versions ?? []).slice().sort((a, b) => compareFull(b.v, a.v));
	if (!versions.length) return { error: "No versions available for extension.", status: 404 };

	if (!requestedVersion || requestedVersion.toLowerCase() === "latest") {
		const finals = versions.filter((e) => versionType(e.v) === "release");
		if (finals.length) return { entry: finals[0], rolling: true };
		if (allowPrerelease) {
			const nonSnap = versions.filter((e) => versionType(e.v) !== "snapshot");
			return { entry: nonSnap[0] ?? versions[0], rolling: true };
		}
		return { error: "No final release available (pass prerelease=1 to allow pre-releases).", status: 404 };
	}

	const entry = versions.find((e) => e.v === requestedVersion);
	if (!entry) return { error: `Unknown extension version "${requestedVersion}".`, status: 404 };
	const t = versionType(entry.v);
	if (t !== "release" && !allowPrerelease) {
		return { error: `Pre-release extension version "${requestedVersion}" requires prerelease=1.`, status: 400 };
	}
	return { entry, rolling: false };
}

/**
 * Resolve query parameters (?core=, ?preset=, ?ext=, ?prerelease=) against the R2 catalog.
 * Returns { error, status } or { coreVersion, coreUrl, extensions, recipe, recipeHash, filename, permalink, rolling, prerelease }.
 */
export async function resolveRecipe(env, readData, params, origin = "https://download.lucee.org") {
	const allowPrerelease = params.get("prerelease") === "1" || params.get("prerelease") === "true";
	const coreSpec = params.get("core") ?? "9.0";
	const presetId = (params.get("preset") ?? "").trim().toLowerCase();
	const extParam = params.get("ext") ?? "";

	if (presetId && !PRESETS[presetId]) {
		return { error: `Unknown preset "${presetId}". Valid presets: ${Object.keys(PRESETS).join(", ")}.`, status: 400 };
	}

	const [coreData, extIndex] = await Promise.all([
		readData(env, "core.json"),
		readData(env, "extensions.json")
	]);
	if (!coreData) return { error: "Core index is unavailable.", status: 503 };
	if (!extIndex) return { error: "Extensions index is unavailable.", status: 503 };

	const coreRes = resolveCoreEntry(coreData, coreSpec, allowPrerelease);
	if (coreRes.error) return coreRes;
	const coreEntry = coreRes.entry;
	const coreUrl = coreLinks(coreEntry).jar;
	if (!coreUrl || !isAllowedArtifactUrl(coreUrl)) {
		return { error: `Download URL for Lucee ${coreEntry.v} jar is not available.`, status: 404 };
	}

	let rolling = coreRes.rolling || Boolean(presetId);

	// Combine preset extensions (if any) + explicit ?ext= items (deduplicated by groupId:artifactId)
	const requested = [];
	if (presetId) {
		for (const coord of PRESETS[presetId].extensions) {
			requested.push({ ref: coord, version: "" });
		}
	}
	const parsedExt = parseExtParam(extParam);
	if (parsedExt.error) return parsedExt;
	for (const item of parsedExt.items) requested.push(item);

	if (requested.length > MAX_EXTENSIONS) {
		return { error: `Too many extensions requested (max ${MAX_EXTENSIONS}).`, status: 400 };
	}

	const catalog = extIndex.extensions ?? [];
	const byKey = new Map();
	for (const item of requested) {
		const cat = resolveExtensionRef(item.ref, catalog);
		if (!cat) return { error: `Unknown extension "${item.ref}".`, status: 404 };
		const key = `${cat.g}:${cat.a}`;
		// Explicit ?ext= item overrides preset entry if both specify the same extension
		byKey.set(key, { groupId: cat.g, artifactId: cat.a, name: cat.name, requestedVersion: item.version });
	}

	const resolvedExtensions = [];
	const details = await Promise.all(
		[...byKey.values()].map(async (item) => {
			const detail = await readData(env, `extensions/${item.groupId}/${item.artifactId}.json`);
			return { item, detail };
		})
	);

	let needsPrereleaseFlag = allowPrerelease;
	for (const { item, detail } of details) {
		// Presets may contain an extension whose latest is currently RC/BETA (e.g. osgi-extension 1.0.0.5-BETA);
		// for preset resolution fall back to pre-release only if no final exists at all.
		const picked = pickExtensionVersion(detail, item.requestedVersion, allowPrerelease || Boolean(presetId && !item.requestedVersion));
		if (picked.error) {
			return { error: `${item.groupId}:${item.artifactId}: ${picked.error}`, status: picked.status };
		}
		if (picked.rolling) rolling = true;
		if (versionType(picked.entry.v) !== "release") needsPrereleaseFlag = true;
		const url = extensionLexUrl(item.groupId, item.artifactId, picked.entry);
		if (!url || !isAllowedArtifactUrl(url)) {
			return { error: `Download URL for ${item.groupId}:${item.artifactId}@${picked.entry.v} is not available.`, status: 404 };
		}
		resolvedExtensions.push({
			groupId: item.groupId,
			artifactId: item.artifactId,
			name: item.name,
			version: picked.entry.v,
			url
		});
	}

	const extensions = sortExtensions(resolvedExtensions);
	const recipe = canonicalRecipeString(coreEntry.v, extensions);
	const recipeHash = sha256Text(recipe);
	const filename = customJarFilename(coreEntry.v, recipeHash);
	const permalink = buildPermalink(origin, {
		core: coreEntry.v,
		extensions,
		prerelease: needsPrereleaseFlag
	});

	return {
		coreVersion: coreEntry.v,
		coreUrl,
		extensions,
		recipe,
		recipeHash,
		filename,
		permalink,
		rolling,
		prerelease: needsPrereleaseFlag
	};
}

async function fetchArtifactBytes(fetchFn, url, maxRemainingBytes, label) {
	if (!isAllowedArtifactUrl(url)) throw new Error(`Refused disallowed artifact URL for ${label}`);
	const res = await fetchFn(url, { redirect: "follow" });
	if (!res.ok) throw new Error(`Upstream returned HTTP ${res.status} for ${label}`);
	const cl = parseInt(res.headers.get("content-length") ?? "0", 10);
	if (Number.isFinite(cl) && cl > maxRemainingBytes) {
		throw new Error(`Artifact ${label} exceeds maximum custom JAR size limit (${Math.round(MAX_TOTAL_BYTES / 1048576)} MiB)`);
	}
	const ab = await res.arrayBuffer();
	if (ab.byteLength > maxRemainingBytes) {
		throw new Error(`Artifact ${label} exceeds maximum custom JAR size limit (${Math.round(MAX_TOTAL_BYTES / 1048576)} MiB)`);
	}
	return new Uint8Array(ab);
}

function cacheBucket(env) {
	return env.CUSTOM_JARS ?? env.DATA;
}

function jarCacheKey(recipeHash) {
	return `custom-jars/${recipeHash}.jar`;
}

function shaCacheKey(recipeHash) {
	return `custom-jars/${recipeHash}.sha256`;
}

/**
 * Handle /api/custom-jar, /api/custom-jar.sha256, and /api/custom-jar/recipe.
 * fetchFn is injectable for unit tests (defaults to globalThis.fetch).
 */
export async function handleCustomJarRequest(request, env, readData, fetchFn = globalThis.fetch) {
	const url = new URL(request.url);
	const path = url.pathname.toLowerCase();
	const origin = url.origin;

	const resolved = await resolveRecipe(env, readData, url.searchParams, origin);
	if (resolved.error) return errorResponse(resolved.error, resolved.status);

	const pinnedQuery = buildPinnedQuery({
		core: resolved.coreVersion,
		extensions: resolved.extensions,
		prerelease: resolved.prerelease
	});

	// ── /api/custom-jar/recipe (JSON metadata & scriptable equivalents) ──
	if (path === "/api/custom-jar/recipe") {
		return jsonResponse({
			core: resolved.coreVersion,
			extensions: resolved.extensions.map(({ groupId, artifactId, name, version }) => ({ groupId, artifactId, name, version })),
			recipe: resolved.recipe,
			recipeHash: resolved.recipeHash,
			filename: resolved.filename,
			permalink: resolved.permalink,
			downloadUrl: `${origin}/api/custom-jar?${pinnedQuery}`,
			sha256Url: `${origin}/api/custom-jar.sha256?${pinnedQuery}`,
			cfConfig: buildCfConfigSnippet(resolved.extensions),
			curlCommand: buildCurlSnippet(origin, {
				core: resolved.coreVersion,
				extensions: resolved.extensions,
				prerelease: resolved.prerelease,
				filename: resolved.filename
			}),
			manifestChanges: {
				"Require-Extension": resolved.extensions.map((e) => `${e.groupId}:${e.artifactId}:${e.version}`).join(",") || "(removed)",
				"Extensions-Config-Only": resolved.extensions.length > 0 ? "false" : "(unchanged)",
				"Lucee-Custom-Recipe": resolved.recipe,
				"Lucee-Custom-Permalink": resolved.permalink
			}
		}, 200, {
			"cache-control": resolved.rolling ? "public, max-age=300" : "public, max-age=3600"
		});
	}

	// Rolling URLs redirect to the canonical pinned URL so CDN & R2 cache immutably
	if (resolved.rolling) {
		const target = `${origin}${path}?${pinnedQuery}`;
		return new Response(null, {
			status: 302,
			headers: {
				location: target,
				"cache-control": "public, max-age=300"
			}
		});
	}

	const bucket = cacheBucket(env);
	const jKey = jarCacheKey(resolved.recipeHash);
	const sKey = shaCacheKey(resolved.recipeHash);
	const wantsSha = path === "/api/custom-jar.sha256";

	// 1. Check R2 cache first
	if (bucket && typeof bucket.get === "function") {
		if (wantsSha) {
			const cachedSha = await bucket.get(sKey);
			if (cachedSha) {
				const body = request.method === "HEAD" ? null : cachedSha.body;
				return new Response(body, {
					status: 200,
					headers: {
						"content-type": "text/plain; charset=utf-8",
						"cache-control": "public, max-age=31536000, immutable",
						"access-control-allow-origin": "*",
						"x-content-type-options": "nosniff",
						"x-lucee-custom-cache": "HIT"
					}
				});
			}
		} else {
			if (request.method === "HEAD" && typeof bucket.head === "function") {
				const headObj = await bucket.head(jKey);
				if (headObj) {
					return new Response(null, {
						status: 200,
						headers: jarHeaders(resolved, headObj.size, headObj.customMetadata?.sha256 ?? "", "HIT")
					});
				}
			} else {
				const cachedJar = await bucket.get(jKey);
				if (cachedJar) {
					const body = request.method === "HEAD" ? null : cachedJar.body;
					return new Response(body, {
						status: 200,
						headers: jarHeaders(resolved, cachedJar.size, cachedJar.customMetadata?.sha256 ?? "", "HIT")
					});
				}
			}
		}
	}

	// 2. Cache miss — apply optional Workers Rate Limiting binding before building
	if (env.CUSTOM_JAR_LIMITER && typeof env.CUSTOM_JAR_LIMITER.limit === "function") {
		const ip = request.headers.get("cf-connecting-ip") ?? "anonymous";
		const { success } = await env.CUSTOM_JAR_LIMITER.limit({ key: ip });
		if (!success) {
			return errorResponse("Too many uncached custom JAR builds. Please retry shortly.", 429, {
				"retry-after": "60"
			});
		}
	}

	// 3. Fetch base core JAR + selected .lex files from allowlisted origins
	let remaining = MAX_TOTAL_BYTES;
	let baseJarBytes;
	const extPayloads = [];
	try {
		baseJarBytes = await fetchArtifactBytes(fetchFn, resolved.coreUrl, remaining, `lucee-${resolved.coreVersion}.jar`);
		remaining -= baseJarBytes.byteLength;

		// Fetch extensions sequentially (or small batches) to bound peak memory
		for (const ext of resolved.extensions) {
			const bytes = await fetchArtifactBytes(fetchFn, ext.url, remaining, `${ext.groupId}:${ext.artifactId}@${ext.version}`);
			remaining -= bytes.byteLength;
			extPayloads.push({
				groupId: ext.groupId,
				artifactId: ext.artifactId,
				version: ext.version,
				bytes
			});
		}
	} catch (err) {
		const msg = err?.message ?? String(err);
		const status = msg.includes("exceeds maximum") ? 413 : 502;
		return errorResponse(msg, status);
	}

	// 4. Rewrite JAR without recompressing existing entries
	let built;
	try {
		built = await buildCustomJar(baseJarBytes, {
			extensions: extPayloads,
			recipe: resolved.recipe,
			permalink: resolved.permalink
		});
	} catch (err) {
		return errorResponse(`Failed to build custom JAR: ${err?.message ?? err}`, 500);
	}

	const shaLine = `${built.sha256}  ${resolved.filename}\n`;

	// 5. Persist both .jar and .sha256 to R2 cache (best-effort if bucket supports put)
	if (bucket && typeof bucket.put === "function") {
		try {
			await uploadPartsToR2(bucket, jKey, built.parts, built.totalBytes, {
				contentType: "application/java-archive",
				contentDisposition: `attachment; filename="${resolved.filename}"`
			});
			await bucket.put(sKey, shaLine, {
				httpMetadata: { contentType: "text/plain; charset=utf-8" }
			});
		} catch (err) {
			// Do not fail the download if R2 cache write fails (e.g. read-only preview)
			console.error("custom-jar R2 cache write failed:", err);
		}
	}

	if (wantsSha) {
		return new Response(request.method === "HEAD" ? null : shaLine, {
			status: 200,
			headers: {
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "public, max-age=31536000, immutable",
				"access-control-allow-origin": "*",
				"x-content-type-options": "nosniff",
				"x-lucee-custom-cache": "MISS"
			}
		});
	}

	return new Response(request.method === "HEAD" ? null : partsToStream(built.parts), {
		status: 200,
		headers: jarHeaders(resolved, built.totalBytes, built.sha256, "MISS")
	});
}

function jarHeaders(resolved, size, sha256, cacheStatus) {
	const h = {
		"content-type": "application/java-archive",
		"content-disposition": `attachment; filename="${resolved.filename}"`,
		"cache-control": "public, max-age=31536000, immutable",
		"etag": `"${resolved.recipeHash}"`,
		"access-control-allow-origin": "*",
		"x-content-type-options": "nosniff",
		"x-lucee-custom-recipe-hash": resolved.recipeHash,
		"x-lucee-custom-permalink": resolved.permalink,
		"x-lucee-custom-cache": cacheStatus
	};
	if (Number.isFinite(size) && size > 0) h["content-length"] = String(size);
	if (sha256) h["x-lucee-custom-sha256"] = sha256;
	return h;
}
