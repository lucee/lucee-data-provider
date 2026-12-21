export interface Env {
	ARTIFACTS: R2Bucket;
	ASSETS?: Fetcher;
	SERVED_HOSTS?: string;
	LEGACY_FALLBACK_ENABLED?: string;
	LEGACY_FALLBACK_ORIGIN?: string;
	BUNDLE_INDEX_KEY?: string;
	BUNDLE_INDEX_TTL_SECONDS?: string;
	MAVEN_BRIDGE_URL?: string;
	FORGEBOX_ENGINE_URL?: string;
	DOWNLOAD_CACHE_SECONDS?: string;
	LATEST_CACHE_SECONDS?: string;
	NOT_FOUND_CACHE_SECONDS?: string;
	CORE_EXISTENCE_CACHE_SECONDS?: string;
}

export interface Config {
	servedHosts: Set<string>;
	legacyFallbackEnabled: boolean;
	legacyFallbackOrigin: string;
	bundleIndexKey: string;
	bundleIndexTtlSeconds: number;
	mavenBridgeUrl: string;
	forgeboxEngineUrl: string;
	downloadCacheSeconds: number;
	latestCacheSeconds: number;
	notFoundCacheSeconds: number;
	coreExistenceCacheSeconds: number;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined || value === "") return fallback;
	const lower = value.trim().toLowerCase();
	if (lower === "true" || lower === "1" || lower === "yes") return true;
	if (lower === "false" || lower === "0" || lower === "no") return false;
	return fallback;
}

function parseSeconds(value: string | undefined, fallback: number): number {
	if (value === undefined || value === "") return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) return fallback;
	return Math.floor(n);
}

function withTrailingSlash(url: string): string {
	return url.endsWith("/") ? url : url + "/";
}

function withoutTrailingSlash(url: string): string {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

export function loadConfig(env: Env): Config {
	const servedHosts = new Set(
		(env.SERVED_HOSTS ?? "update.lucee.org,extension.lucee.org,release.lucee.org,snapshot.lucee.org,stable.lucee.org")
			.split(",")
			.map((h) => h.trim().toLowerCase())
			.filter(Boolean)
	);

	return {
		servedHosts,
		legacyFallbackEnabled: parseBool(env.LEGACY_FALLBACK_ENABLED, true),
		legacyFallbackOrigin: withoutTrailingSlash((env.LEGACY_FALLBACK_ORIGIN ?? "https://lucee-update-712327080957.europe-west1.run.app").trim()),
		bundleIndexKey: (env.BUNDLE_INDEX_KEY ?? "bundles/index.json").trim(),
		bundleIndexTtlSeconds: parseSeconds(env.BUNDLE_INDEX_TTL_SECONDS, 300),
		mavenBridgeUrl: withTrailingSlash((env.MAVEN_BRIDGE_URL ?? "https://maven.lucee-services.com/").trim()),
		forgeboxEngineUrl: withTrailingSlash((env.FORGEBOX_ENGINE_URL ?? "https://downloads.ortussolutions.com/lucee/lucee/").trim()),
		downloadCacheSeconds: parseSeconds(env.DOWNLOAD_CACHE_SECONDS, 86400),
		latestCacheSeconds: parseSeconds(env.LATEST_CACHE_SECONDS, 300),
		notFoundCacheSeconds: parseSeconds(env.NOT_FOUND_CACHE_SECONDS, 300),
		coreExistenceCacheSeconds: parseSeconds(env.CORE_EXISTENCE_CACHE_SECONDS, 86400),
	};
}
