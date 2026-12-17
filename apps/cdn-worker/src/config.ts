import type { Env } from "./env";

export interface CdnConfig {
	s3: { bucket: string; region: string; accessKeyId: string; secretAccessKey: string };
	/** "" = no HTTP fallback (unset, or refused because it points at this worker) */
	cdnUpstreamUrl: string;
	servedHosts: string[];
	fill: boolean;
	snapshotPrefix: string;
	streamMaxBytes: number;
	timeoutSeconds: number;
	artifactsRedirectUrl: string;
	mavenCentralUrl: string;
	githubReleasesUrl: string;
	negativeTtlSeconds: number;
	passthroughTtlSeconds: number;
	/** true: R2 misses (files, robots.txt, the bucket listing, metadata the bridge does not have) are read from the S3 bucket */
	s3Fallback: boolean;
	/** Maven bridge (maven.lucee-services.com) that generates org/lucee maven-metadata.xml and listings from R2; "" = not used */
	mavenBridgeUrl: string;
}

/** R2 key of the copy of the bucket listing at "/" (written by scripts/copy-root-to-r2.mjs) */
export const ROOT_LISTING_KEY = "_lucee-cdn/root-listing.xml";

/** hostnames that will point at this worker; never usable as its upstream */
export const ALWAYS_SERVED_HOSTS = ["cdn.lucee.org"];

function withSlash(url: string): string {
	return url.endsWith("/") ? url : url + "/";
}

function num(value: string | undefined, fallback: number): number {
	const n = Number((value ?? "").trim());
	return value !== undefined && value.trim().length && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** false when `url` points at a hostname this worker serves (would loop) or is not an https URL */
export function isUsableUpstream(url: string, servedHosts: string[], requestHost?: string): boolean {
	let host: string;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		host = parsed.hostname.toLowerCase();
	} catch {
		return false;
	}
	const served = new Set([...servedHosts, ...ALWAYS_SERVED_HOSTS].map((h) => h.toLowerCase()));
	if (requestHost) served.add(requestHost.toLowerCase());
	return !served.has(host);
}

export function loadConfig(env: Env, requestHost?: string): CdnConfig {
	const servedHosts = (env.SERVED_HOSTS ?? "")
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter((h) => h.length);
	const rawUpstream = (env.CDN_UPSTREAM_URL ?? "").trim();
	let cdnUpstreamUrl = rawUpstream.length ? withSlash(rawUpstream) : "";
	if (cdnUpstreamUrl.length && !isUsableUpstream(cdnUpstreamUrl, servedHosts, requestHost)) {
		console.error(`lucee-cdn CDN_UPSTREAM_URL [${cdnUpstreamUrl}] points at a hostname this worker serves, the HTTP fallback is off`);
		cdnUpstreamUrl = "";
	}
	const rawBridge = (env.MAVEN_BRIDGE_URL ?? "https://maven.lucee-services.com/").trim();
	let mavenBridgeUrl = rawBridge.length ? withSlash(rawBridge) : "";
	if (mavenBridgeUrl.length && !isUsableUpstream(mavenBridgeUrl, servedHosts, requestHost)) {
		console.error("lucee-cdn MAVEN_BRIDGE_URL [" + mavenBridgeUrl + "] points at a hostname this worker serves, the bridge is not used");
		mavenBridgeUrl = "";
	}
	return {
		s3: {
			bucket: (env.S3_UPSTREAM_BUCKET ?? "").trim() || "lucee-downloads",
			region: (env.S3_UPSTREAM_REGION ?? "").trim() || "eu-west-1",
			accessKeyId: (env.S3_UPSTREAM_ACCESS_KEY_ID ?? "").trim(),
			secretAccessKey: (env.S3_UPSTREAM_SECRET_ACCESS_KEY ?? "").trim()
		},
		cdnUpstreamUrl,
		servedHosts,
		fill: (env.R2_FILL_ON_MISS ?? "true").trim().toLowerCase() !== "false",
		snapshotPrefix: env.R2_SNAPSHOT_PREFIX ?? "snapshots/",
		streamMaxBytes: num(env.R2_FILL_STREAM_MAX_MB, 32) * 1024 * 1024,
		timeoutSeconds: num(env.TIMEOUT, 300),
		artifactsRedirectUrl: withSlash((env.ARTIFACTS_REDIRECT_URL ?? "").trim() || "https://artifacts.lucee.org/"),
		mavenCentralUrl: withSlash((env.MAVEN_CENTRAL_URL ?? "").trim() || "https://repo1.maven.org/maven2/"),
		githubReleasesUrl: withSlash((env.GITHUB_RELEASES_URL ?? "").trim() || "https://github.com/lucee/Lucee/releases/download/"),
		negativeTtlSeconds: num(env.NEGATIVE_CACHE_TTL_MINUTES, 5) * 60,
		passthroughTtlSeconds: num(env.PASSTHROUGH_CACHE_TTL_MINUTES, 5) * 60,
		s3Fallback: (env.S3_FALLBACK ?? "true").trim().toLowerCase() !== "false",
		mavenBridgeUrl
	};
}
