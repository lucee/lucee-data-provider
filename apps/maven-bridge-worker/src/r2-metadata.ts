// List Maven artifacts and versions from the R2 bucket the worker serves.
// Release/RC/BETA/ALPHA objects live under <R2_PREFIX>org/lucee/<artifact>/<version>/.
// SNAPSHOT objects live under <R2_PREFIX><R2_SNAPSHOT_PREFIX>org/lucee/<artifact>/<version>/.
// Both locations are listed and the results are unioned.
import type { BridgeConfig } from "./config";
import type { DirectoryEntry } from "./metadata-generate";

export interface R2ListRoots {
	r2Prefix: string;
	r2SnapshotPrefix: string;
}

export function listRootsFromConfig(config: Pick<BridgeConfig, "r2Prefix" | "r2SnapshotPrefix">): R2ListRoots {
	return { r2Prefix: config.r2Prefix, r2SnapshotPrefix: config.r2SnapshotPrefix };
}

function dir(prefix: string): string {
	if (!prefix) return "";
	return prefix.endsWith("/") ? prefix : prefix + "/";
}

/** Maven-layout prefixes to list: the release tree and the SNAPSHOT tree. */
export function mavenLayoutPrefixes(groupPath: string, roots: R2ListRoots): string[] {
	const group = groupPath.replace(/^\/+|\/+$/g, "") + "/";
	const base = dir(roots.r2Prefix);
	const snap = dir(roots.r2SnapshotPrefix);
	const prefixes = [`${base}${group}`];
	if (snap) prefixes.push(`${base}${snap}${group}`);
	return [...new Set(prefixes)];
}

async function listAllPrefixes(bucket: R2Bucket, prefix: string): Promise<string[]> {
	const out: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, delimiter: "/", cursor, limit: 1000 });
		for (const entry of page.delimitedPrefixes ?? []) out.push(entry);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

function childName(prefix: string, full: string): string {
	const rest = full.slice(prefix.length).replace(/\/+$/, "");
	return rest.includes("/") ? "" : rest;
}

export async function listArtifactIds(bucket: R2Bucket, groupPath: string, roots: R2ListRoots): Promise<string[]> {
	const names = new Set<string>();
	for (const prefix of mavenLayoutPrefixes(groupPath, roots)) {
		for (const entry of await listAllPrefixes(bucket, prefix)) {
			const name = childName(prefix, entry);
			if (name) names.add(name);
		}
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}

export async function listArtifactVersions(
	bucket: R2Bucket,
	groupPath: string,
	artifactId: string,
	roots: R2ListRoots
): Promise<string[]> {
	const versions = new Set<string>();
	for (const root of mavenLayoutPrefixes(groupPath, roots)) {
		const artifactPrefix = `${root}${artifactId}/`;
		for (const entry of await listAllPrefixes(bucket, artifactPrefix)) {
			const version = childName(artifactPrefix, entry);
			if (version) versions.add(version);
		}
	}
	return [...versions];
}

export async function listDirectoryEntries(
	bucket: R2Bucket,
	groupPath: string,
	roots: R2ListRoots
): Promise<DirectoryEntry[]> {
	return (await listArtifactIds(bucket, groupPath, roots)).map((name) => ({ name }));
}

export interface R2ObjectEntry {
	name: string;
	uploaded?: Date;
}

/**
 * Files stored directly in a version directory (org/lucee/<artifact>/<version>/), from the release
 * tree and, for SNAPSHOT versions, the SNAPSHOT tree. Sub-directories and metadata files are ignored.
 */
export async function listVersionFiles(
	bucket: R2Bucket,
	groupPath: string,
	artifactId: string,
	version: string,
	roots: R2ListRoots
): Promise<R2ObjectEntry[]> {
	const byName = new Map<string, R2ObjectEntry>();
	for (const root of mavenLayoutPrefixes(groupPath, roots)) {
		const prefix = `${root}${artifactId}/${version}/`;
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix, delimiter: "/", cursor, limit: 1000, include: ["httpMetadata"] });
			for (const obj of page.objects ?? []) {
				const name = obj.key.slice(prefix.length);
				if (!name || name.includes("/")) continue;
				const lower = name.toLowerCase();
				if (lower.startsWith("maven-metadata") || lower === "index.html") continue;
				if (!byName.has(name)) byName.set(name, { name, uploaded: obj.uploaded });
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One object of a Maven tree: its key relative to the tree prefix (org/lucee/...) and its upload time.
 * Metadata files (maven-metadata*, index.html) are kept, because a version directory that only holds
 * them still counts as a version directory; MavenTreeIndex.versionFiles leaves them out.
 */
export interface MavenTreeKey {
	k: string;
	/** upload time in epoch ms */
	u?: number;
}

/** one entry per layout prefix (release tree, SNAPSHOT tree), in the order of mavenLayoutPrefixes */
export type MavenTreeScan = MavenTreeKey[][];

/**
 * Lists every object below the release tree and the SNAPSHOT tree, without a delimiter, 1000 keys per
 * page. A few dozen list calls replace the per-artifact and per-version listings of a full rebuild.
 */
export async function scanMavenTrees(bucket: R2Bucket, groupPath: string, roots: R2ListRoots): Promise<MavenTreeScan> {
	const result: MavenTreeScan = [];
	for (const prefix of mavenLayoutPrefixes(groupPath, roots)) {
		const keys: MavenTreeKey[] = [];
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix, cursor, limit: 1000 });
			for (const obj of page.objects ?? []) {
				const k = obj.key.slice(prefix.length);
				if (k.length) keys.push(obj.uploaded ? { k, u: obj.uploaded.getTime() } : { k });
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		result.push(keys);
	}
	return result;
}

/** one layout root: its keys grouped by artifact and version directory */
interface RootIndex {
	/** artifact -> version -> files stored in that version directory (metadata files included) */
	artifacts: Map<string, Map<string, MavenTreeKey[]>>;
}

function buildRootIndex(keys: MavenTreeKey[]): RootIndex {
	const artifacts = new Map<string, Map<string, MavenTreeKey[]>>();
	for (const key of keys) {
		const slash = key.k.indexOf("/");
		// an object stored directly in the group directory is not a directory
		if (slash <= 0) continue;
		const artifactId = key.k.slice(0, slash);
		let versions = artifacts.get(artifactId);
		if (!versions) {
			versions = new Map();
			artifacts.set(artifactId, versions);
		}
		const rest = key.k.slice(slash + 1);
		const vslash = rest.indexOf("/");
		// an object stored directly in the artifact directory is not a version directory
		if (vslash <= 0) continue;
		const version = rest.slice(0, vslash);
		let files = versions.get(version);
		if (!files) {
			files = [];
			versions.set(version, files);
		}
		files.push({ k: rest.slice(vslash + 1), u: key.u });
	}
	return { artifacts };
}

/** seconds the tree index stays in KV without a refresh (the hourly cron refreshes it) */
export const TREE_KV_TTL_SECONDS = 7 * 24 * 60 * 60;

/** stored form of the tree index in KV */
export interface StoredMavenTree {
	generatedAt: string;
	scan: MavenTreeScan;
}

/**
 * The scanned Maven trees, answering the same questions as the delimiter listings in this file:
 * artifact ids, versions of an artifact and the files of a version, with the same results.
 */
export class MavenTreeIndex {
	private readonly indexes: RootIndex[];

	constructor(readonly scan: MavenTreeScan) {
		this.indexes = scan.map(buildRootIndex);
	}

	static relativeKey(key: string, groupPath: string, roots: R2ListRoots): { root: number; k: string } | undefined {
		const full = key.replace(/^\/+/, "");
		const prefixes = mavenLayoutPrefixes(groupPath, roots);
		// the SNAPSHOT prefix is checked first when the release prefix is a prefix of it
		let best: { root: number; k: string } | undefined;
		prefixes.forEach((prefix, root) => {
			if (full.startsWith(prefix) && (!best || prefix.length > prefixes[best.root].length)) {
				best = { root, k: full.slice(prefix.length) };
			}
		});
		return best;
	}

	/** same as listArtifactIds */
	artifactIds(): string[] {
		const names = new Set<string>();
		for (const index of this.indexes) for (const name of index.artifacts.keys()) names.add(name);
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	/** same as listArtifactVersions (unsorted, like it) */
	versions(artifactId: string): string[] {
		const versions = new Set<string>();
		for (const index of this.indexes) {
			const v = index.artifacts.get(artifactId);
			if (v) for (const version of v.keys()) versions.add(version);
		}
		return [...versions];
	}

	/** records an object written after the scan; false when the key is outside both trees or already known */
	addKey(key: string, groupPath: string, roots: R2ListRoots, uploaded = Date.now()): boolean {
		const rel = MavenTreeIndex.relativeKey(key, groupPath, roots);
		if (!rel || !rel.k.length || rel.root >= this.scan.length) return false;
		const keys = this.scan[rel.root];
		if (keys.some((e) => e.k === rel.k)) return false;
		keys.push({ k: rel.k, u: uploaded });
		this.indexes[rel.root] = buildRootIndex(keys);
		return true;
	}

	/** true when the artifact directory exists in either tree */
	hasArtifact(artifactId: string): boolean {
		return this.indexes.some((index) => index.artifacts.has(artifactId));
	}

	/** same as listVersionFiles */
	versionFiles(artifactId: string, version: string): R2ObjectEntry[] {
		const byName = new Map<string, R2ObjectEntry>();
		for (const index of this.indexes) {
			const files = index.artifacts.get(artifactId)?.get(version);
			if (!files) continue;
			for (const f of files) {
				const name = f.k;
				if (!name || name.includes("/")) continue;
				const lower = name.toLowerCase();
				if (lower.startsWith("maven-metadata") || lower === "index.html") continue;
				if (!byName.has(name)) byName.set(name, { name, uploaded: f.u !== undefined ? new Date(f.u) : undefined });
			}
		}
		return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	}
}

/**
 * Parse an R2 object key into a Maven artifact the metadata generator cares about.
 * Metadata files and objects outside the group layout are ignored (so a notification
 * about a generated file, if one were ever stored, cannot retrigger itself).
 */
export function artifactFromR2Key(
	key: string,
	groupPath: string,
	roots: R2ListRoots
): { artifactId: string } | undefined {
	let rest = key.replace(/^\/+/, "");
	const base = dir(roots.r2Prefix);
	if (base) {
		if (!rest.startsWith(base)) return undefined;
		rest = rest.slice(base.length);
	}
	const snap = dir(roots.r2SnapshotPrefix);
	if (snap && rest.startsWith(snap)) rest = rest.slice(snap.length);
	const group = groupPath.replace(/^\/+|\/+$/g, "") + "/";
	if (!rest.startsWith(group)) return undefined;
	rest = rest.slice(group.length);
	const parts = rest.split("/").filter((p) => p.length);
	if (parts.length < 2) return undefined;
	const fileName = parts[parts.length - 1].toLowerCase();
	if (fileName.startsWith("maven-metadata") || fileName === "index.html") return undefined;
	return { artifactId: parts[0] };
}

export function eventObjectKeys(body: unknown): string[] {
	const keys: string[] = [];
	const take = (value: unknown) => {
		if (!value || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		const object = record.object && typeof record.object === "object" ? (record.object as Record<string, unknown>) : record;
		const key = object.key ?? record.key ?? record.objectKey;
		if (typeof key === "string" && key.length) keys.push(key);
	};
	if (Array.isArray(body)) {
		for (const item of body) take(item);
	} else {
		take(body);
		if (body && typeof body === "object" && Array.isArray((body as { events?: unknown[] }).events)) {
			for (const item of (body as { events: unknown[] }).events) take(item);
		}
	}
	return keys;
}
