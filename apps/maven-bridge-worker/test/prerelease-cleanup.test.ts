import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import {
	DEFAULT_PRERELEASE_QUALIFIERS,
	DEFAULT_PRERELEASE_RETENTION_DAYS,
	PRERELEASE_CLEANUP_CRON,
	PRERELEASE_CLEANUP_RESUME_KEY,
	cleanupExpiredPrereleases,
	formatCleanupSummary,
	isOlderThan,
	isSharedMavenMetadataKey,
	isUnderSnapshotPrefix,
	keyHasPrereleaseQualifier,
	parseQualifiers,
	parseRetentionDays,
	readPrereleaseCleanupConfig,
	runPrereleaseCleanup,
	shouldDeleteKey,
	type PrereleaseCleanupConfig
} from "../src/prerelease-cleanup";
import { METADATA_GENERATION_KEY } from "../src/store";
import wranglerToml from "../wrangler.toml?raw";
import { readTomlVar } from "../scripts/lifecycle.mjs";
import { mockFetch, resetState, testEnv } from "./helpers";

const bindings = env as unknown as Env;

beforeEach(async () => {
	await resetState();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("prerelease key matching", () => {
	it("matches Maven version qualifiers case-sensitively, including classifiers and version folders", () => {
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar")).toBe(true);
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC-light.jar")).toBe(true);
		expect(keyHasPrereleaseQualifier("lucee-light-7.1.2.184-RC.jar")).toBe(true);
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.pom")).toBe(true);
		expect(keyHasPrereleaseQualifier("org/lucee/extension/1.2.0.3-BETA/extension-1.2.0.3-BETA.lex")).toBe(true);
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/7.1.2.184-RC/maven-metadata.xml")).toBe(true);
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/7.1.2.184/lucee-7.1.2.184.jar")).toBe(false);
		expect(keyHasPrereleaseQualifier("org/lucee/lucee/maven-metadata.xml")).toBe(false);
		expect(keyHasPrereleaseQualifier("lucee-7.1.2.184.jar")).toBe(false);
		expect(keyHasPrereleaseQualifier("something-RECALL.jar")).toBe(false);
		expect(keyHasPrereleaseQualifier("something-ALPHABET.jar")).toBe(false);
		expect(keyHasPrereleaseQualifier("lucee-7.1.2.184-rc.jar")).toBe(false);
		expect(keyHasPrereleaseQualifier("lucee-7.1.2.184-ALPHA.jar", ["BETA", "RC"])).toBe(false);
	});

	it("does not treat shared maven-metadata.xml as a pre-release key", () => {
		expect(isSharedMavenMetadataKey("org/lucee/lucee/maven-metadata.xml")).toBe(true);
		expect(isSharedMavenMetadataKey("org/lucee/maven-metadata.xml.sha1")).toBe(true);
		expect(isSharedMavenMetadataKey("org/lucee/lucee/7.1.2.184-RC/maven-metadata.xml")).toBe(false);
		expect(isSharedMavenMetadataKey("lucee-7.1.2.184-RC.jar")).toBe(false);
	});

	it("skips the snapshot prefix", () => {
		expect(isUnderSnapshotPrefix("snapshots/org/lucee/lucee/7.1.0.10-SNAPSHOT/lucee-7.1.0.10-SNAPSHOT.jar", "snapshots/")).toBe(true);
		expect(isUnderSnapshotPrefix("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar", "snapshots/")).toBe(false);
	});

	it("applies the age threshold inclusively", () => {
		const now = new Date("2026-12-05T17:00:00Z");
		const days90 = new Date("2026-09-06T17:00:00Z");
		const days89 = new Date("2026-09-07T17:00:00Z");
		const days91 = new Date("2026-09-05T17:00:00Z");
		expect(isOlderThan(days90, now, 90)).toBe(true);
		expect(isOlderThan(days91, now, 90)).toBe(true);
		expect(isOlderThan(days89, now, 90)).toBe(false);
		expect(isOlderThan(now, now, 90)).toBe(false);
	});

	it("shouldDeleteKey combines qualifier, age, snapshot skip and shared metadata", () => {
		const now = new Date("2026-12-05T17:00:00Z");
		const old = new Date("2026-01-01T00:00:00Z");
		const recent = new Date("2026-12-01T00:00:00Z");
		const cfg = { qualifiers: [...DEFAULT_PRERELEASE_QUALIFIERS], retentionDays: 90, snapshotPrefix: "snapshots/" };
		expect(shouldDeleteKey("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar", old, now, cfg)).toBe(true);
		expect(shouldDeleteKey("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC-light.jar", old, now, cfg)).toBe(true);
		expect(shouldDeleteKey("org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar", recent, now, cfg)).toBe(false);
		expect(shouldDeleteKey("org/lucee/lucee/7.1.2.184/lucee-7.1.2.184.jar", old, now, cfg)).toBe(false);
		expect(shouldDeleteKey("org/lucee/lucee/maven-metadata.xml", old, now, cfg)).toBe(false);
		expect(shouldDeleteKey("snapshots/org/lucee/lucee/7.1.0.10-SNAPSHOT/lucee-7.1.0.10-SNAPSHOT.jar", old, now, cfg)).toBe(false);
		expect(shouldDeleteKey("org/lucee/lucee/7.1.2.184-RC/maven-metadata.xml", old, now, cfg)).toBe(true);
	});

	it("parses qualifier and retention config", () => {
		expect(parseQualifiers(undefined)).toEqual(["ALPHA", "BETA", "RC"]);
		expect(parseQualifiers("-ALPHA.,-BETA.,-RC.")).toEqual(["ALPHA", "BETA", "RC"]);
		expect(parseQualifiers("ALPHA, BETA")).toEqual(["ALPHA", "BETA"]);
		expect(() => parseQualifiers(",,,")).toThrow(/R2_PRERELEASE_QUALIFIERS/);
		expect(parseRetentionDays(undefined)).toBe(DEFAULT_PRERELEASE_RETENTION_DAYS);
		expect(parseRetentionDays("0")).toBe(0);
		expect(parseRetentionDays("90")).toBe(90);
		expect(() => parseRetentionDays("-1")).toThrow(/R2_PRERELEASE_RETENTION_DAYS/);
		expect(() => parseRetentionDays("90.5")).toThrow(/R2_PRERELEASE_RETENTION_DAYS/);
		expect(readPrereleaseCleanupConfig({} as Env)).toEqual({
			retentionDays: 90,
			qualifiers: ["ALPHA", "BETA", "RC"],
			dryRun: false,
			r2Prefix: "",
			snapshotPrefix: "snapshots/"
		} satisfies PrereleaseCleanupConfig);
		expect(readPrereleaseCleanupConfig({ R2_PRERELEASE_CLEANUP_DRY_RUN: "true", R2_PREFIX: "maven" } as Env)).toMatchObject({
			dryRun: true,
			r2Prefix: "maven/"
		});
	});

	it("keeps the defaults in wrangler.toml", () => {
		expect(readTomlVar(wranglerToml, "R2_PRERELEASE_RETENTION_DAYS")).toBe("90");
		expect(readTomlVar(wranglerToml, "R2_PRERELEASE_QUALIFIERS")).toBe("ALPHA,BETA,RC");
		expect(readTomlVar(wranglerToml, "R2_PRERELEASE_CLEANUP_DRY_RUN")).toBe("false");
		expect(wranglerToml).toContain(`"${PRERELEASE_CLEANUP_CRON}"`);
		expect(wranglerToml).toContain('"0 * * * *"');
	});
});

/** In-memory R2 list/delete used to control uploaded dates and pagination. */
function memoryBucket(seed: { key: string; uploaded: Date }[] = []) {
	const store = new Map(seed.map((o) => [o.key, o]));
	const bucket = {
		store,
		async put(key: string, _value: unknown, options?: { customMetadata?: { uploaded?: string } }) {
			const uploaded = options?.customMetadata?.uploaded ? new Date(options.customMetadata.uploaded) : new Date();
			store.set(key, { key, uploaded });
		},
		async delete(keys: string | string[]) {
			for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
		},
		async list(opts: R2ListOptions = {}) {
			const prefix = opts.prefix ?? "";
			const delimiter = opts.delimiter;
			const limit = opts.limit ?? 1000;
			const allKeys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
			const asObject = (key: string) => ({
				key,
				uploaded: store.get(key)!.uploaded,
				size: 1,
				etag: "x",
				httpEtag: "x",
				checksums: {},
				storageClass: "Standard",
				version: ""
			});
			if (!delimiter) {
				const keys = opts.cursor ? allKeys.filter((k) => k > opts.cursor!) : allKeys;
				const window = keys.slice(0, limit);
				const truncated = keys.length > limit;
				return {
					objects: window.map(asObject),
					truncated,
					cursor: truncated ? window[window.length - 1] : undefined
				};
			}
			// Like S3/R2: each unique first-level prefix is one result, plus objects at this level.
			type Entry = { type: "prefix"; name: string } | { type: "object"; key: string };
			const entries: Entry[] = [];
			const seen = new Set<string>();
			for (const key of allKeys) {
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf(delimiter);
				if (slash >= 0) {
					const name = prefix + rest.slice(0, slash + delimiter.length);
					if (!seen.has(name)) {
						seen.add(name);
						entries.push({ type: "prefix", name });
					}
				} else {
					entries.push({ type: "object", key });
				}
			}
			const nameOf = (entry: Entry) => (entry.type === "prefix" ? entry.name : entry.key);
			let start = 0;
			if (opts.cursor) {
				const exact = entries.findIndex((entry) => nameOf(entry) === opts.cursor);
				start = exact >= 0 ? exact + 1 : entries.findIndex((entry) => nameOf(entry) > opts.cursor!);
				if (start < 0) start = entries.length;
			}
			const window = entries.slice(start, start + limit);
			const truncated = start + limit < entries.length;
			const last = window[window.length - 1];
			return {
				objects: window.filter((entry): entry is { type: "object"; key: string } => entry.type === "object").map((entry) => asObject(entry.key)),
				delimitedPrefixes: window.filter((entry): entry is { type: "prefix"; name: string } => entry.type === "prefix").map((entry) => entry.name),
				truncated,
				cursor: truncated && last ? nameOf(last) : undefined
			};
		}
	};
	return bucket as typeof bucket & R2Bucket;
}

function memoryKv() {
	const store = new Map<string, string>();
	return {
		store,
		async get(key: string) {
			return store.get(key) ?? null;
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async delete(key: string) {
			store.delete(key);
		}
	} as unknown as KVNamespace & { store: Map<string, string> };
}

const NOW = new Date("2026-12-05T17:00:00Z");
const OLD = new Date("2026-01-01T00:00:00Z");
const RECENT = new Date("2026-11-20T00:00:00Z");

const baseConfig = (): PrereleaseCleanupConfig => ({
	retentionDays: 90,
	qualifiers: ["ALPHA", "BETA", "RC"],
	dryRun: false,
	r2Prefix: "",
	snapshotPrefix: "snapshots/"
});

describe("cleanupExpiredPrereleases", () => {
	it("deletes expired ALPHA, BETA and RC objects, including classifiers, and leaves everything else", async () => {
		const bucket = memoryBucket([
			{ key: "lucee-light-7.1.2.184-RC.jar", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC-light.jar", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar.sha1", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.184-RC/maven-metadata.xml", uploaded: OLD },
			{ key: "org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", uploaded: OLD },
			{ key: "org/lucee/ext/1.0.0.1-BETA/ext-1.0.0.1-BETA.lex", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.184-RC/lucee-7.1.2.184-RC.jar", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar", uploaded: OLD },
			{ key: "org/lucee/lucee/7.1.2.200-RC/lucee-7.1.2.200-RC.jar", uploaded: RECENT },
			{ key: "org/lucee/lucee/maven-metadata.xml", uploaded: OLD },
			{ key: "org/lucee/maven-metadata.xml", uploaded: OLD },
			{ key: "snapshots/org/lucee/lucee/7.1.3.0-SNAPSHOT/lucee-7.1.3.0-SNAPSHOT.jar", uploaded: OLD },
			{ key: "snapshots/org/lucee/lucee/7.1.2.184-RC-SNAPSHOT/lucee-7.1.2.184-RC-SNAPSHOT.jar", uploaded: OLD }
		]);
		const kv = memoryKv();
		const summary = await cleanupExpiredPrereleases({ bucket, kv, config: baseConfig(), now: NOW });
		expect(summary.completed).toBe(true);
		expect(summary.dryRun).toBe(false);
		expect(summary.disabled).toBe(false);
		expect(summary.skippedSnapshot).toBe(0); // the snapshot prefix is not listed
		expect([...bucket.store.keys()].sort()).toEqual([
			"org/lucee/lucee/7.1.2.200-RC/lucee-7.1.2.200-RC.jar",
			"org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar",
			"org/lucee/lucee/maven-metadata.xml",
			"org/lucee/maven-metadata.xml",
			"snapshots/org/lucee/lucee/7.1.2.184-RC-SNAPSHOT/lucee-7.1.2.184-RC-SNAPSHOT.jar",
			"snapshots/org/lucee/lucee/7.1.3.0-SNAPSHOT/lucee-7.1.3.0-SNAPSHOT.jar"
		]);
		expect(kv.store.size).toBe(0);
		expect(summary.matched).toBeGreaterThanOrEqual(7);
		expect(summary.deleted).toBe(summary.matched);
	});

	it("does not delete in dry-run, but still reports matches", async () => {
		const bucket = memoryBucket([{ key: "org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", uploaded: OLD }]);
		const summary = await cleanupExpiredPrereleases({
			bucket,
			kv: memoryKv(),
			config: { ...baseConfig(), dryRun: true },
			now: NOW
		});
		expect(summary.matched).toBeGreaterThanOrEqual(1);
		expect(summary.deleted).toBe(0);
		expect(summary.dryRun).toBe(true);
		expect(bucket.store.has("org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar")).toBe(true);
	});

	it("is disabled when retention is 0", async () => {
		const bucket = memoryBucket([{ key: "org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", uploaded: OLD }]);
		const kv = memoryKv();
		await kv.put(PRERELEASE_CLEANUP_RESUME_KEY, JSON.stringify({ phase: "walk", prefixes: ["org/"] }));
		const summary = await cleanupExpiredPrereleases({
			bucket,
			kv,
			config: { ...baseConfig(), retentionDays: 0 },
			now: NOW
		});
		expect(summary.disabled).toBe(true);
		expect(summary.deleted).toBe(0);
		expect(bucket.store.size).toBe(1);
		expect(kv.store.has(PRERELEASE_CLEANUP_RESUME_KEY)).toBe(false);
	});

	it("resumes on the next run when a listing budget is exhausted", async () => {
		const objects = [];
		for (let i = 0; i < 25; i++) {
			const n = String(i).padStart(3, "0");
			objects.push({ key: `org/lucee/lucee/7.0.0.${n}-ALPHA/lucee-7.0.0.${n}-ALPHA.jar`, uploaded: OLD });
		}
		objects.push({ key: "org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar", uploaded: OLD });
		const bucket = memoryBucket(objects);
		const kv = memoryKv();
		const first = await cleanupExpiredPrereleases({
			bucket,
			kv,
			config: baseConfig(),
			now: NOW,
			maxListPages: 2,
			listLimit: 10
		});
		expect(first.completed).toBe(false);
		expect(first.resumed).toBe(false);
		expect(kv.store.has(PRERELEASE_CLEANUP_RESUME_KEY)).toBe(true);
		const remainingAfterFirst = bucket.store.size;
		expect(remainingAfterFirst).toBeGreaterThan(1);
		expect(remainingAfterFirst).toBeLessThan(objects.length);

		const second = await cleanupExpiredPrereleases({
			bucket,
			kv,
			config: baseConfig(),
			now: NOW,
			maxListPages: 20,
			listLimit: 10
		});
		expect(second.resumed).toBe(true);
		expect(second.completed).toBe(true);
		expect([...bucket.store.keys()]).toEqual(["org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar"]);
		expect(kv.store.has(PRERELEASE_CLEANUP_RESUME_KEY)).toBe(false);
	});

	it("formats a short log summary", () => {
		expect(formatCleanupSummary({
			scanned: 10,
			matched: 3,
			deleted: 3,
			skippedSnapshot: 0,
			listPages: 2,
			dryRun: false,
			completed: true,
			resumed: false,
			disabled: false
		})).toBe("scanned=10 matched=3 deleted=3 skippedSnapshot=0 pages=2 dryRun=false completed=true resumed=false disabled=false");
	});
});

describe("scheduled pre-release cleanup", () => {
	async function put(key: string, uploaded: Date) {
		await bindings.ARTIFACTS!.put(key, "x", { customMetadata: { uploaded: uploaded.toISOString() } });
	}

	it("deletes expired pre-releases from the bound bucket when the daily cron runs", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await put("org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar", OLD);
		await put("org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", OLD);
		await put("org/lucee/lucee/maven-metadata.xml", OLD);
		await put("snapshots/org/lucee/lucee/7.1.3.0-SNAPSHOT/lucee-7.1.3.0-SNAPSHOT.jar", OLD);
		// Miniflare sets uploaded to the put time; run with a "now" 91 days later via the exported helper first
		const day91 = new Date(Date.now() + 91 * 86_400_000);
		await runPrereleaseCleanup(testEnv({ R2_MODE: "serve" }), { now: day91 });
		const keys = (await bindings.ARTIFACTS!.list()).objects.map((o) => o.key).sort();
		expect(keys).toEqual([
			"org/lucee/lucee/7.1.3.10/lucee-7.1.3.10.jar",
			"org/lucee/lucee/maven-metadata.xml",
			"snapshots/org/lucee/lucee/7.1.3.0-SNAPSHOT/lucee-7.1.3.0-SNAPSHOT.jar"
		]);
		log.mockRestore();
	});

	it("runs the cleanup from the scheduled handler for the daily cron and leaves the hourly sync alone", async () => {
		await put("org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", OLD);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const day91 = new Date(Date.now() + 91 * 86_400_000);
		vi.setSystemTime(day91);
		try {
			const ctx = createExecutionContext();
			await worker.scheduled(
				createScheduledController({ cron: PRERELEASE_CLEANUP_CRON }) as never,
				testEnv(),
				ctx
			);
			await waitOnExecutionContext(ctx);
		} finally {
			vi.useRealTimers();
		}
		expect((await bindings.ARTIFACTS!.list()).objects.map((o) => o.key)).toEqual([]);
		expect(log.mock.calls.some((c) => String(c[0]) === "prerelease cleanup" && String(c[1]).includes("deleted="))).toBe(
			true
		);
		expect(await bindings.BRIDGE_CACHE.get(METADATA_GENERATION_KEY)).not.toBeNull();
	});

	it("does not delete objects during a dry-run scheduled pass", async () => {
		await put("org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar", OLD);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const day91 = new Date(Date.now() + 91 * 86_400_000);
		vi.setSystemTime(day91);
		try {
			const ctx = createExecutionContext();
			await worker.scheduled(
				createScheduledController({ cron: PRERELEASE_CLEANUP_CRON }) as never,
				testEnv({ R2_PRERELEASE_CLEANUP_DRY_RUN: "true" }),
				ctx
			);
			await waitOnExecutionContext(ctx);
		} finally {
			vi.useRealTimers();
		}
		expect((await bindings.ARTIFACTS!.list()).objects.map((o) => o.key)).toEqual([
			"org/lucee/lucee/7.0.0.1-ALPHA/lucee-7.0.0.1-ALPHA.jar"
		]);
		expect(log.mock.calls.some((c) => String(c[1]).includes("dryRun=true"))).toBe(true);
		log.mockRestore();
	});

	it("still fills KV from the hourly cron after the daily cleanup cron is added", async () => {
		mockFetch({
			"https://www.forgebox.io/rest/extension/provider/info?type=all&withLogo=false": () =>
				Response.json({ extensions: [] }),
			"https://extension.lucee.org/rest/extension/provider/info?type=all&withLogo=false": Response.json({
				extensions: []
			})
		});
		const ctx = createExecutionContext();
		await worker.scheduled(createScheduledController({ cron: "0 * * * *" }) as never, testEnv(), ctx);
		await waitOnExecutionContext(ctx);
		expect(await bindings.BRIDGE_CACHE.get("index:io.forgebox")).not.toBeNull();
	});
});
