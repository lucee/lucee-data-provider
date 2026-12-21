import type { Config, Env } from "./env";

export type CoreArtifactType = "lco" | "jar" | "light" | "zero" | "war" | "express";

const CORE_ARTIFACT_SPECS: Record<CoreArtifactType, { classifier: string; extension: string }> = {
	lco: { classifier: "", extension: "lco" },
	jar: { classifier: "", extension: "jar" },
	light: { classifier: "light", extension: "jar" },
	zero: { classifier: "zero", extension: "jar" },
	war: { classifier: "", extension: "war" },
	express: { classifier: "express", extension: "zip" },
};

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9]+)?$/;
const FORGEBOX_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(-[A-Z]+)?$/;

interface ExistenceEntry {
	exists: boolean;
	until: number;
}

const existenceCache = new Map<string, ExistenceEntry>();
const MAX_EXISTENCE_ENTRIES = 5000;

export function resetCoreExistenceCache(): void {
	existenceCache.clear();
}

export function isValidCoreVersion(version: string): boolean {
	return VERSION_PATTERN.test(version.trim());
}

/**
 * Matches UpdateProvider.cfc forgeboxEngineLocation():
 * uppercases qualifier, validates X.Y.Z.W[-QUALIFIER], and builds the CommandBox zip URL.
 */
export function forgeboxEngineLocation(version: string, light: boolean, config: Config): string | null {
	const v = version.trim().toUpperCase();
	if (!FORGEBOX_VERSION_PATTERN.test(v)) {
		return null;
	}
	return config.forgeboxEngineUrl + v + "/cf-engine-" + v + (light ? "-light" : "") + ".zip";
}

export function coreMavenKey(type: CoreArtifactType, version: string): string {
	const spec = CORE_ARTIFACT_SPECS[type];
	const suffix = spec.classifier ? "-" + spec.classifier : "";
	return "org/lucee/lucee/" + version + "/lucee-" + version + suffix + "." + spec.extension;
}

export function coreMavenUrl(type: CoreArtifactType, version: string, config: Config): string {
	return config.mavenBridgeUrl + coreMavenKey(type, version);
}

/**
 * Checks whether a core artifact exists in R2 (ARTIFACTS) or on MAVEN_BRIDGE_URL (via HEAD),
 * with bounded in-memory caching.
 */
export async function coreArtifactExists(
	type: CoreArtifactType,
	version: string,
	env: Env,
	config: Config
): Promise<{ exists: boolean; url: string }> {
	const key = coreMavenKey(type, version);
	const url = config.mavenBridgeUrl + key;

	const now = Date.now();
	if (config.coreExistenceCacheSeconds > 0) {
		const cached = existenceCache.get(url);
		if (cached && now < cached.until) {
			return { exists: cached.exists, url };
		}
	}

	// Fast path: check shared R2 bucket directly
	try {
		const head = await env.ARTIFACTS.head(key);
		if (head) {
			rememberExistence(url, true, config.coreExistenceCacheSeconds);
			return { exists: true, url };
		}
	} catch {
		// Fall through to HTTP HEAD check against Maven bridge
	}

	// Fallback check: HEAD against maven.lucee-services.com (covers S3/Central/GitHub bridge overlays)
	let exists = false;
	let ttl = config.notFoundCacheSeconds;
	try {
		const res = await fetch(url, { method: "HEAD", redirect: "follow" });
		exists = res.status >= 200 && res.status < 400;
		ttl = exists ? config.coreExistenceCacheSeconds : config.notFoundCacheSeconds;
	} catch {
		// Match UpdateProvider.cfc: if the HEAD check itself fails, redirect rather than hide a real file
		exists = true;
		ttl = 60;
	}

	if (config.coreExistenceCacheSeconds > 0) {
		rememberExistence(url, exists, ttl);
	}
	return { exists, url };
}

function rememberExistence(url: string, exists: boolean, ttlSeconds: number): void {
	if (ttlSeconds <= 0) return;
	if (existenceCache.size >= MAX_EXISTENCE_ENTRIES) {
		existenceCache.clear();
	}
	existenceCache.set(url, { exists, until: Date.now() + ttlSeconds * 1000 });
}
