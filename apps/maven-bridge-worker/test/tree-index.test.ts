import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
	listArtifactIds,
	listArtifactVersions,
	listVersionFiles,
	MavenTreeIndex,
	scanMavenTrees
} from "../src/r2-metadata";
import { call, forgeboxRoute, mockFetch, resetState, testEnv } from "./helpers";

const bucket = () => (env as unknown as { ARTIFACTS: R2Bucket }).ARTIFACTS;
const kv = () => (env as unknown as { BRIDGE_CACHE: KVNamespace }).BRIDGE_CACHE;
const ROOTS = { r2Prefix: "", r2SnapshotPrefix: "snapshots/" };
const R2 = { METADATA_SOURCE: "r2" };

async function put(key: string, body = "x"): Promise<void> {
	await bucket().put(key, body);
}

/** counts the R2 list calls made while fn runs */
async function countLists(fn: () => Promise<unknown>): Promise<number> {
	const spy = vi.spyOn(bucket(), "list");
	try {
		await fn();
		return spy.mock.calls.length;
	} finally {
		spy.mockRestore();
	}
}

async function runHourlyCron(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "0 * * * *" }) as never, testEnv(R2), ctx);
	await waitOnExecutionContext(ctx);
}

async function sendQueue(keys: string[]): Promise<void> {
	const ctx = createExecutionContext();
	const batch = {
		queue: "lucee-artifacts-object-created",
		messages: keys.map((key, i) => ({
			id: String(i),
			timestamp: new Date(),
			attempts: 1,
			body: { action: "PutObject", object: { key } },
			ack() {},
			retry() {}
		}))
	};
	await worker.queue(batch as never, testEnv(R2), ctx);
	await waitOnExecutionContext(ctx);
}

async function treeKeys(): Promise<string[]> {
	const list = await kv().list({ prefix: "r2-tree:" });
	return list.keys.map((k) => k.name);
}

/** release + SNAPSHOT objects, metadata-only version directories, odd keys, duplicates across trees */
async function seed(): Promise<void> {
	for (const key of [
		"org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex",
		"org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex.sha1",
		"org/lucee/redis-extension/2.0.0.1/maven-metadata.xml",
		"org/lucee/redis-extension/2.1.0.0-RC/maven-metadata.xml",
		"org/lucee/redis-extension/stray.txt",
		"org/lucee/redis-extension/3.0.0.1-SNAPSHOT/redis-extension-3.0.0.1-SNAPSHOT.lex",
		"snapshots/org/lucee/redis-extension/3.0.0.1-SNAPSHOT/redis-extension-3.0.0.1-SNAPSHOT.lex",
		"snapshots/org/lucee/redis-extension/3.0.0.1-SNAPSHOT/redis-extension-3.0.0.1-SNAPSHOT.pom",
		"snapshots/org/lucee/redis-extension/3.1.0.0-SNAPSHOT/sub/nested.jar",
		"snapshots/org/lucee/mail-extension/1.0.0.0-SNAPSHOT/mail-extension-1.0.0.0-SNAPSHOT.lex",
		"org/lucee/lucee/7.1.0.1/lucee-7.1.0.1.jar",
		"org/lucee/lucee/7.1.0.1/lucee-7.1.0.1-light.jar",
		"org/lucee/only-file.txt",
		"org/lucee/mcp-extension/1.0.0.0/mcp-extension-1.0.0.0.lex",
		"other/prefix/file.jar"
	]) {
		await put(key);
	}
}

beforeEach(async () => {
	await resetState();
	mockFetch({ "https://www.forgebox.io/rest/extension/provider/info?type=all&withLogo=false": forgeboxRoute() });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("tree index: one paginated scan answers like the delimiter listings", () => {
	it("returns the same artifact ids, versions and version files for the release and SNAPSHOT trees", async () => {
		await seed();
		const scan = await scanMavenTrees(bucket(), "org/lucee", ROOTS);
		expect(scan.length).toBe(2);
		const tree = new MavenTreeIndex(scan);

		const ids = await listArtifactIds(bucket(), "org/lucee", ROOTS);
		expect(tree.artifactIds()).toEqual(ids);
		expect(ids).toContain("mail-extension");
		expect(ids).not.toContain("only-file.txt");

		for (const id of [...ids, "missing-artifact"]) {
			const versions = await listArtifactVersions(bucket(), "org/lucee", id, ROOTS);
			expect([...tree.versions(id)].sort(), id).toEqual([...versions].sort());
			for (const v of [...versions, "0.0.0.0"]) {
				const files = await listVersionFiles(bucket(), "org/lucee", id, v, ROOTS);
				expect(tree.versionFiles(id, v), id + "/" + v).toEqual(files);
			}
		}
		// a version directory holding only maven-metadata.xml is a version, with no listed files
		expect(tree.versions("redis-extension")).toContain("2.1.0.0-RC");
		expect(tree.versionFiles("redis-extension", "2.1.0.0-RC")).toEqual([]);
	});

	it("scans both trees in a handful of list calls, also with more than 1000 keys", async () => {
		await Promise.all(
			Array.from({ length: 1100 }, (_, i) => put("org/lucee/bulk/1.0." + i + "/bulk-1.0." + i + ".jar"))
		);
		await put("snapshots/org/lucee/bulk/2.0.0.0-SNAPSHOT/bulk-2.0.0.0-SNAPSHOT.jar");
		let scan!: Awaited<ReturnType<typeof scanMavenTrees>>;
		const lists = await countLists(async () => {
			scan = await scanMavenTrees(bucket(), "org/lucee", ROOTS);
		});
		expect(lists).toBe(3); // two pages of the release tree, one of the SNAPSHOT tree
		expect(new MavenTreeIndex(scan).versions("bulk").length).toBe(1101);
	});
});

describe("tree index in the worker", () => {
	it("hourly rebuild stores the tree index and lists R2 only for the scan", async () => {
		await seed();
		const lists = await countLists(runHourlyCron);
		expect(lists).toBe(2);
		expect((await treeKeys()).length).toBe(1);

		const group = await call("/org/lucee/maven-metadata.xml", {}, R2);
		const xml = await group.text();
		expect(xml).toContain("<artifactId>redis-extension</artifactId>");
		expect(xml).toContain("<artifactId>mail-extension</artifactId>");
		expect(xml).not.toContain("mcp-extension");
		const index = await (await call("/org/lucee/", {}, R2)).text();
		expect(index).toContain('href="lucee/"');
		expect(index).toContain('href="redis-extension/"');
	});

	it("serves generated listings and metadata from the stored index without listing R2", async () => {
		await seed();
		await runHourlyCron();
		// a fresh cache generation drops every Cache API entry, so each request is rebuilt
		const paths = [
			"/org/lucee/",
			"/org/lucee/maven-metadata.xml",
			"/org/lucee/redis-extension/",
			"/org/lucee/redis-extension/maven-metadata.xml",
			"/org/lucee/redis-extension/2.0.0.1/",
			"/org/lucee/redis-extension/3.0.0.1-SNAPSHOT/",
			"/org/lucee/redis-extension/3.0.0.1-SNAPSHOT/maven-metadata.xml",
			"/org/lucee/redis-extension/3.0.0.1-SNAPSHOT/maven-metadata.xml.sha1"
		];
		const bodies: string[] = [];
		const lists = await countLists(async () => {
			for (const p of paths) {
				const res = await call(p, {}, R2);
				expect(res.status, p).toBe(200);
				bodies.push(await res.text());
			}
		});
		expect(lists).toBe(0);
		expect(bodies[2]).toContain('href="2.0.0.1/"');
		expect(bodies[2]).toContain('href="3.0.0.1-SNAPSHOT/"');
		expect(bodies[5]).toContain('href="redis-extension-3.0.0.1-SNAPSHOT.pom"');
		expect(bodies[6]).toContain("<extension>pom</extension>");
	});

	it("answers unknown artifacts and versions with 404 without listing R2 or writing KV", async () => {
		await seed();
		await runHourlyCron();
		const before = (await kv().list()).keys.map((k) => k.name).sort();
		const paths: string[] = [];
		for (let i = 0; i < 15; i++) {
			paths.push("/org/lucee/does-not-exist-" + i + "/");
			paths.push("/org/lucee/does-not-exist-" + i + "/maven-metadata.xml");
			paths.push("/org/lucee/redis-extension/9.9." + i + ".0/");
			paths.push("/org/lucee/redis-extension/9.9." + i + ".0-SNAPSHOT/maven-metadata.xml");
		}
		paths.push("/org/lucee/redis-extension/2.0.0.1/maven-metadata.xml"); // release version: no version metadata
		const putSpy = vi.spyOn(kv(), "put");
		const lists = await countLists(async () => {
			for (const p of paths) {
				const res = await call(p, {}, R2);
				expect(res.status, p).toBe(404);
			}
		});
		expect(lists).toBe(0);
		expect(putSpy).not.toHaveBeenCalled();
		expect((await kv().list()).keys.map((k) => k.name).sort()).toEqual(before);
	});

	it("upload queue adds the new keys to the stored index without listing R2", async () => {
		await seed();
		await runHourlyCron();
		await put("org/lucee/redis-extension/2.2.0.0/redis-extension-2.2.0.0.lex");
		await put("org/lucee/new-extension/1.0.0.0/new-extension-1.0.0.0.lex");
		const lists = await countLists(() =>
			sendQueue([
				"org/lucee/redis-extension/2.2.0.0/redis-extension-2.2.0.0.lex",
				"org/lucee/new-extension/1.0.0.0/new-extension-1.0.0.0.lex"
			])
		);
		expect(lists).toBe(0);
		const listing = await call("/org/lucee/redis-extension/", {}, R2);
		expect(await listing.text()).toContain('href="2.2.0.0/"');
		const meta = await call("/org/lucee/redis-extension/maven-metadata.xml", {}, R2);
		expect(await meta.text()).toContain("<version>2.2.0.0</version>");
		const index = await call("/org/lucee/", {}, R2);
		expect(await index.text()).toContain('href="new-extension/"');
	});

	it("scans once when no index is stored yet, then reuses it", async () => {
		await seed();
		const first = await countLists(() => call("/org/lucee/lucee/", {}, R2));
		expect(first).toBe(2);
		await kv().put("cache-generation", crypto.randomUUID());
		await kv().put("metadata-generation", crypto.randomUUID());
		// the generation change drops the stored index; the next request scans again
		const again = await countLists(() => call("/org/lucee/lucee/7.1.0.1/", {}, R2));
		expect(again).toBe(2);
		const reuse = await countLists(() => call("/org/lucee/lucee/", {}, R2));
		expect(reuse).toBe(0);
	});
});
