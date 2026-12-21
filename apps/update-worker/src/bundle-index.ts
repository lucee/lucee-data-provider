import type { Config, Env } from "./env";

export interface BundleIndexEntry {
	status: "resolved" | "pending-upload";
	url: string | null;
	sha1?: string | null;
	size?: number | null;
	source?: string;
	liveStatus?: number;
	step?: string;
	target?: string;
	latest?: boolean;
}

export interface BundleNotFoundEntry {
	liveStatus?: number;
	reason?: string;
	centralUrl?: string;
	centralCoordinates?: string;
}

export interface BundleIndexFile {
	format: string;
	formatVersion: number;
	generated?: string;
	aliases?: Record<string, string[]>;
	bundles: Record<string, Record<string, BundleIndexEntry>>;
	notFound?: Record<string, Record<string, BundleNotFoundEntry>>;
}

export interface CompiledBundleIndex {
	raw: BundleIndexFile;
	etag: string | null;
	/** lowercase bundle name -> canonical key in raw.bundles */
	bundleKeys: Map<string, string>;
	/** lowercase bundle name -> canonical key in raw.notFound */
	notFoundKeys: Map<string, string>;
	/** lowercase bundle name -> alias list */
	aliases: Map<string, string[]>;
}

export type BundleLookupResult =
	| { kind: "resolved"; url: string; matchedName: string; versionKey: string; isLatest: boolean; entry: BundleIndexEntry }
	| { kind: "pending-upload"; matchedName: string; versionKey: string; isLatest: boolean; entry: BundleIndexEntry }
	| { kind: "not-found"; matchedName: string; versionKey: string; entry: BundleNotFoundEntry }
	| { kind: "unknown"; versionKey: string };

interface CachedIndex {
	key: string;
	compiled: CompiledBundleIndex;
	expiresAt: number;
}

let cachedIndex: CachedIndex | null = null;

export function resetBundleIndexCache(): void {
	cachedIndex = null;
}

export function compileBundleIndex(raw: BundleIndexFile, etag: string | null = null): CompiledBundleIndex {
	const bundleKeys = new Map<string, string>();
	for (const name of Object.keys(raw.bundles ?? {})) {
		bundleKeys.set(name.toLowerCase(), name);
	}

	const notFoundKeys = new Map<string, string>();
	for (const name of Object.keys(raw.notFound ?? {})) {
		notFoundKeys.set(name.toLowerCase(), name);
	}

	const aliases = new Map<string, string[]>();
	for (const [name, list] of Object.entries(raw.aliases ?? {})) {
		if (Array.isArray(list)) {
			aliases.set(name.toLowerCase(), list);
		}
	}

	return { raw, etag, bundleKeys, notFoundKeys, aliases };
}

/**
 * Loads bundles/index.json from R2 with in-memory TTL caching (and conditional ETag reuse).
 * Returns null if the R2 object does not exist yet (e.g. before initial index upload).
 */
export async function loadBundleIndex(env: Env, config: Config): Promise<CompiledBundleIndex | null> {
	const now = Date.now();
	if (config.bundleIndexTtlSeconds > 0 && cachedIndex && cachedIndex.key === config.bundleIndexKey && now < cachedIndex.expiresAt) {
		return cachedIndex.compiled;
	}

	const prev = cachedIndex && cachedIndex.key === config.bundleIndexKey ? cachedIndex : null;
	const obj = await env.ARTIFACTS.get(
		config.bundleIndexKey,
		prev?.compiled.etag ? { onlyIf: { etagDoesNotMatch: prev.compiled.etag } } : undefined
	);

	if (!obj) {
		cachedIndex = null;
		return null;
	}

	// If ETag matched, R2 returns R2Object without body (not R2ObjectBody)
	if (!("body" in obj) && prev) {
		prev.expiresAt = now + config.bundleIndexTtlSeconds * 1000;
		return prev.compiled;
	}

	const bodyObj = obj as R2ObjectBody;
	const raw = (await bodyObj.json()) as BundleIndexFile;
	const compiled = compileBundleIndex(raw, bodyObj.httpEtag ?? bodyObj.etag ?? null);

	if (config.bundleIndexTtlSeconds > 0) {
		cachedIndex = {
			key: config.bundleIndexKey,
			compiled,
			expiresAt: now + config.bundleIndexTtlSeconds * 1000,
		};
	} else {
		cachedIndex = null;
	}

	return compiled;
}

/**
 * Rename rule matching BundleDownloadService.cfc step 6 and FORMAT.md section 3:
 * if the name contains "-", replace every "-" with ".";
 * otherwise, if it contains ".", replace every "." with "-".
 */
export function renameBundleName(name: string): string | null {
	if (name.includes("-")) {
		return name.replaceAll("-", ".");
	}
	if (name.includes(".")) {
		return name.replaceAll(".", "-");
	}
	return null;
}

function getBundleEntry(index: CompiledBundleIndex, candidateName: string, versionKey: string): { canonical: string; entry: BundleIndexEntry } | null {
	const canonical = index.bundleKeys.get(candidateName.toLowerCase());
	if (!canonical) return null;
	const versions = index.raw.bundles[canonical];
	if (!versions) return null;
	const entry = Object.prototype.hasOwnProperty.call(versions, versionKey) ? versions[versionKey] : undefined;
	if (!entry) return null;
	return { canonical, entry };
}

function getNotFoundEntry(index: CompiledBundleIndex, candidateName: string, versionKey: string): { canonical: string; entry: BundleNotFoundEntry } | null {
	const canonical = index.notFoundKeys.get(candidateName.toLowerCase());
	if (!canonical) return null;
	const versions = index.raw.notFound?.[canonical];
	if (!versions) return null;
	const entry = Object.prototype.hasOwnProperty.call(versions, versionKey) ? versions[versionKey] : undefined;
	if (!entry) return null;
	return { canonical, entry };
}

/**
 * Looks up (bundle, version) in the compiled index using the exact order defined in FORMAT.md:
 * 1. bundles: exact -> alias -> rename (no aliases after rename)
 * 2. notFound: exact -> alias -> rename (no aliases after rename)
 * 3. unknown
 */
export function lookupBundle(index: CompiledBundleIndex, bundleName: string, bundleVersion: string): BundleLookupResult {
	const isLatest = bundleVersion.toLowerCase() === "latest";
	const versionKey = isLatest ? "latest" : bundleVersion;

	const candidates: string[] = [bundleName];
	const aliasList = index.aliases.get(bundleName.toLowerCase());
	if (aliasList) {
		for (const a of aliasList) {
			candidates.push(a);
		}
	}
	const renamed = renameBundleName(bundleName);
	if (renamed) {
		candidates.push(renamed);
	}

	// Step 1: check resolved / pending-upload entries in bundles
	for (const candidate of candidates) {
		const hit = getBundleEntry(index, candidate, versionKey);
		if (hit) {
			if (hit.entry.status === "resolved" && hit.entry.url) {
				return {
					kind: "resolved",
					url: hit.entry.url,
					matchedName: hit.canonical,
					versionKey,
					isLatest,
					entry: hit.entry,
				};
			}
			return {
				kind: "pending-upload",
				matchedName: hit.canonical,
				versionKey,
				isLatest,
				entry: hit.entry,
			};
		}
	}

	// Step 2: check known 404s in notFound
	for (const candidate of candidates) {
		const miss = getNotFoundEntry(index, candidate, versionKey);
		if (miss) {
			return {
				kind: "not-found",
				matchedName: miss.canonical,
				versionKey,
				entry: miss.entry,
			};
		}
	}

	// Step 3: unknown
	return { kind: "unknown", versionKey };
}
