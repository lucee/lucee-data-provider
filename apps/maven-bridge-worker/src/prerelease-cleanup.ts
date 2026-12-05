// Daily expiry of ALPHA, BETA and RC artifacts in the R2 bucket.
// SNAPSHOT objects under R2_SNAPSHOT_PREFIX are left to the bucket lifecycle rule.
import type { Env } from "./env";
import { val } from "./config";
import { normalizeSnapshotPrefix } from "../scripts/lifecycle.mjs";

export const PRERELEASE_CLEANUP_CRON = "15 3 * * *";
export const DEFAULT_PRERELEASE_RETENTION_DAYS = 90;
export const DEFAULT_PRERELEASE_QUALIFIERS = ["ALPHA", "BETA", "RC"] as const;
export const PRERELEASE_CLEANUP_RESUME_KEY = "prerelease-cleanup:resume";
export const R2_LIST_LIMIT = 1000;
export const R2_DELETE_LIMIT = 1000;
export const DEFAULT_MAX_LIST_PAGES = 200;
export const DEFAULT_TIME_BUDGET_MS = 20_000;

const METADATA_FILES = [
	"maven-metadata.xml",
	"maven-metadata.xml.md5",
	"maven-metadata.xml.sha1",
	"maven-metadata.xml.sha256",
	"maven-metadata.xml.sha512"
];

export interface PrereleaseCleanupConfig {
	retentionDays: number;
	qualifiers: string[];
	dryRun: boolean;
	r2Prefix: string;
	snapshotPrefix: string;
}

export interface CleanupResumeState {
	phase: "discover" | "walk";
	/** list cursor within the current phase / prefix */
	cursor?: string;
	/** remaining prefixes to walk (the current one first); only used in phase "walk" */
	prefixes?: string[];
}

export interface CleanupSummary {
	scanned: number;
	deleted: number;
	matched: number;
	skippedSnapshot: number;
	listPages: number;
	dryRun: boolean;
	completed: boolean;
	resumed: boolean;
	disabled: boolean;
}

export interface CleanupOptions {
	bucket: R2Bucket;
	kv?: KVNamespace;
	config: PrereleaseCleanupConfig;
	now?: Date;
	/** wall-clock time at which the run should stop and persist a cursor */
	deadline?: number;
	maxListPages?: number;
	resumeKey?: string;
	/** used by tests to start mid-way */
	resume?: CleanupResumeState | null;
	/** R2 list page size (max 1000) */
	listLimit?: number;
}

function dir(prefix: string): string {
	if (!prefix) return "";
	return prefix.endsWith("/") ? prefix : prefix + "/";
}

function fileName(key: string): string {
	const i = key.lastIndexOf("/");
	return i < 0 ? key : key.slice(i + 1);
}

function parentDir(key: string): string | null {
	const i = key.lastIndexOf("/");
	if (i < 0) return null;
	return key.slice(0, i + 1);
}

/** "true" / "1" / "yes" / "on", case-insensitive. */
export function isTruthy(value: unknown): boolean {
	return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * Qualifiers are stored without a leading dash or trailing separator ("ALPHA").
 * Accepts wrangler values like "ALPHA,BETA,RC" or "-ALPHA.,-BETA.,-RC.".
 */
export function parseQualifiers(value: unknown, fallback: readonly string[] = DEFAULT_PRERELEASE_QUALIFIERS): string[] {
	const raw = String(value ?? "").trim();
	if (!raw.length) return [...fallback];
	const parsed = raw
		.split(",")
		.map((part) => part.trim().replace(/^-+/, "").replace(/[./]+$/, ""))
		.filter((part) => part.length);
	if (!parsed.length) throw new Error(`Invalid R2_PRERELEASE_QUALIFIERS [${value}]`);
	return parsed;
}

export function parseRetentionDays(value: unknown, fallback = DEFAULT_PRERELEASE_RETENTION_DAYS): number {
	if (value === undefined || String(value).trim() === "") return fallback;
	const days = val(value);
	if (!Number.isFinite(days) || days < 0 || !Number.isInteger(days)) {
		throw new Error(`Invalid R2_PRERELEASE_RETENTION_DAYS [${value}]`);
	}
	return days;
}

export function readPrereleaseCleanupConfig(env: Env): PrereleaseCleanupConfig {
	return {
		retentionDays: parseRetentionDays(env.R2_PRERELEASE_RETENTION_DAYS),
		qualifiers: parseQualifiers(env.R2_PRERELEASE_QUALIFIERS),
		dryRun: isTruthy(env.R2_PRERELEASE_CLEANUP_DRY_RUN),
		r2Prefix: dir(String(env.R2_PREFIX ?? "")),
		snapshotPrefix: normalizeSnapshotPrefix(env.R2_SNAPSHOT_PREFIX)
	};
}

/**
 * A Maven pre-release qualifier in a key: -ALPHA / -BETA / -RC followed by
 * end-of-string, ".", "-", or "/". That covers `lucee-7.1.2.184-RC.jar`,
 * `lucee-7.1.2.184-RC-light.jar` and a version folder `.../7.1.2.184-RC/`,
 * but not a coincidental `-RECALL` or `-ALPHABET`.
 */
export function keyHasPrereleaseQualifier(key: string, qualifiers: readonly string[] = DEFAULT_PRERELEASE_QUALIFIERS): boolean {
	for (const qualifier of qualifiers) {
		const token = `-${qualifier}`;
		let from = 0;
		while (from <= key.length) {
			const at = key.indexOf(token, from);
			if (at < 0) break;
			const after = key.charAt(at + token.length);
			if (after === "" || after === "." || after === "-" || after === "/") return true;
			from = at + token.length;
		}
	}
	return false;
}

export function isMavenMetadataFileName(name: string): boolean {
	return METADATA_FILES.includes(name);
}

/** Group or artifact maven-metadata.xml (no pre-release version in the path). */
export function isSharedMavenMetadataKey(key: string, qualifiers: readonly string[] = DEFAULT_PRERELEASE_QUALIFIERS): boolean {
	return isMavenMetadataFileName(fileName(key)) && !keyHasPrereleaseQualifier(key, qualifiers);
}

export function isUnderSnapshotPrefix(key: string, snapshotPrefix: string): boolean {
	if (!snapshotPrefix) return false;
	return key === snapshotPrefix.slice(0, -1) || key.startsWith(snapshotPrefix);
}

export function isSnapshotListingPrefix(prefix: string, snapshotPrefix: string): boolean {
	if (!snapshotPrefix) return false;
	const p = dir(prefix);
	return p === snapshotPrefix || p.startsWith(snapshotPrefix);
}

export function isOlderThan(uploaded: Date, now: Date, retentionDays: number): boolean {
	return uploaded.getTime() <= now.getTime() - retentionDays * 86_400_000;
}

/**
 * Whether this object should be deleted: a pre-release key (or a file in a
 * pre-release version directory), older than the retention, not under the
 * snapshot prefix, and not a shared (group/artifact) maven-metadata.xml.
 */
export function shouldDeleteKey(
	key: string,
	uploaded: Date,
	now: Date,
	config: Pick<PrereleaseCleanupConfig, "qualifiers" | "retentionDays" | "snapshotPrefix">
): boolean {
	if (isUnderSnapshotPrefix(key, config.snapshotPrefix)) return false;
	if (!keyHasPrereleaseQualifier(key, config.qualifiers)) return false;
	if (isSharedMavenMetadataKey(key, config.qualifiers)) return false;
	return isOlderThan(uploaded, now, config.retentionDays);
}

export function formatCleanupSummary(summary: CleanupSummary): string {
	return [
		`scanned=${summary.scanned}`,
		`matched=${summary.matched}`,
		`deleted=${summary.deleted}`,
		`skippedSnapshot=${summary.skippedSnapshot}`,
		`pages=${summary.listPages}`,
		`dryRun=${summary.dryRun}`,
		`completed=${summary.completed}`,
		`resumed=${summary.resumed}`,
		`disabled=${summary.disabled}`
	].join(" ");
}

function emptySummary(dryRun: boolean, disabled = false): CleanupSummary {
	return {
		scanned: 0,
		deleted: 0,
		matched: 0,
		skippedSnapshot: 0,
		listPages: 0,
		dryRun,
		completed: true,
		resumed: false,
		disabled
	};
}

function metadataKeysForVersionDir(dirPrefix: string): string[] {
	return METADATA_FILES.map((name) => dirPrefix + name);
}

export async function cleanupExpiredPrereleases(options: CleanupOptions): Promise<CleanupSummary> {
	const now = options.now ?? new Date();
	const { bucket, kv, config } = options;
	const resumeKey = options.resumeKey ?? PRERELEASE_CLEANUP_RESUME_KEY;
	const maxPages = options.maxListPages ?? DEFAULT_MAX_LIST_PAGES;
	const listLimit = Math.min(Math.max(options.listLimit ?? R2_LIST_LIMIT, 1), R2_LIST_LIMIT);
	const deadline = options.deadline;
	const snapshotFull = config.r2Prefix + config.snapshotPrefix;
	const summary = emptySummary(config.dryRun, false);

	if (config.retentionDays <= 0) {
		summary.disabled = true;
		if (kv) await kv.delete(resumeKey);
		return summary;
	}

	let state: CleanupResumeState | null =
		options.resume !== undefined
			? options.resume
			: kv
				? parseResume(await kv.get(resumeKey))
				: null;
	summary.resumed = state != null;

	const pending: string[] = [];
	const queued = new Set<string>();

	const overBudget = () =>
		summary.listPages >= maxPages || (deadline !== undefined && Date.now() >= deadline);

	async function flush(): Promise<void> {
		if (!pending.length) return;
		if (!config.dryRun) {
			for (let i = 0; i < pending.length; i += R2_DELETE_LIMIT) {
				const chunk = pending.slice(i, i + R2_DELETE_LIMIT);
				await bucket.delete(chunk);
				summary.deleted += chunk.length;
			}
		}
		pending.length = 0;
	}

	function enqueue(key: string): void {
		if (queued.has(key)) return;
		queued.add(key);
		pending.push(key);
		summary.matched++;
	}

	function consider(obj: { key: string; uploaded: Date }): void {
		summary.scanned++;
		if (isUnderSnapshotPrefix(obj.key, snapshotFull)) {
			summary.skippedSnapshot++;
			return;
		}
		if (!shouldDeleteKey(obj.key, obj.uploaded, now, { ...config, snapshotPrefix: snapshotFull })) return;
		enqueue(obj.key);
		// version-directory metadata would otherwise keep the version visible in listings
		const folder = parentDir(obj.key);
		if (folder && keyHasPrereleaseQualifier(folder, config.qualifiers) && !isMavenMetadataFileName(fileName(obj.key))) {
			for (const meta of metadataKeysForVersionDir(folder)) enqueue(meta);
		}
	}

	async function persist(): Promise<void> {
		await flush();
		if (!kv) return;
		if (!state) await kv.delete(resumeKey);
		else await kv.put(resumeKey, JSON.stringify(state));
	}

	try {
		if (!state || state.phase === "discover") {
			let cursor = state?.cursor;
			while (true) {
				if (overBudget()) {
					state = { phase: "discover", cursor };
					summary.completed = false;
					await persist();
					return summary;
				}
				const page = await bucket.list({
					prefix: config.r2Prefix,
					delimiter: "/",
					cursor,
					limit: listLimit
				});
				summary.listPages++;
				for (const obj of page.objects) consider(obj);
				await flush();
				const prefixes = uniquePrefixes(
					state?.prefixes ?? [],
					(page.delimitedPrefixes ?? []).filter((prefix) => !isSnapshotListingPrefix(prefix, snapshotFull))
				);
				if (!page.truncated) {
					state = { phase: "walk", prefixes };
					break;
				}
				cursor = page.cursor;
				state = { phase: "discover", cursor, prefixes };
			}
		}

		const prefixes = [...(state?.prefixes ?? [])];
		let cursor = state?.phase === "walk" ? state.cursor : undefined;
		while (prefixes.length) {
			const prefix = prefixes[0];
			while (true) {
				if (overBudget()) {
					state = { phase: "walk", prefixes, cursor };
					summary.completed = false;
					await persist();
					return summary;
				}
				const page = await bucket.list({ prefix, cursor, limit: listLimit });
				summary.listPages++;
				for (const obj of page.objects) consider(obj);
				await flush();
				if (!page.truncated) {
					prefixes.shift();
					cursor = undefined;
					state = { phase: "walk", prefixes };
					break;
				}
				cursor = page.cursor;
				state = { phase: "walk", prefixes, cursor };
			}
		}

		state = null;
		summary.completed = true;
		await persist();
		return summary;
	} catch (e) {
		// keep the last committed cursor (already flushed pages only) so a retry can continue
		throw e;
	}
}

function uniquePrefixes(...lists: string[][]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const list of lists) {
		for (const prefix of list) {
			if (seen.has(prefix)) continue;
			seen.add(prefix);
			out.push(prefix);
		}
	}
	return out;
}

function parseResume(raw: string | null): CleanupResumeState | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as CleanupResumeState;
		if (parsed && (parsed.phase === "discover" || parsed.phase === "walk")) return parsed;
	} catch {
		// ignore a corrupt cursor and start from the beginning
	}
	return null;
}

export async function runPrereleaseCleanup(
	env: Env,
	overrides: Partial<Omit<CleanupOptions, "bucket" | "kv" | "config">> = {}
): Promise<CleanupSummary> {
	const config = readPrereleaseCleanupConfig(env);
	if (!env.ARTIFACTS) {
		const summary = emptySummary(config.dryRun, true);
		console.log("prerelease cleanup skipped: no ARTIFACTS binding");
		return summary;
	}
	return cleanupExpiredPrereleases({
		bucket: env.ARTIFACTS,
		kv: env.BRIDGE_CACHE,
		config,
		...overrides
	});
}
