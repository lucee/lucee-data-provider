import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import {
	validateIndex, mergeEntry, parseBatch, inputUrl, rawSearchPaths, bundlesOfLexAll, mavenCoordsOfPath,
	locateBundle, latestVersion, refreshLatest, run, parseArgs, serializeIndex, sha1, FileStore, DEFAULT_SEED, countIndex, R2Store, strongEtag
} from "./bundle-index-update.mjs";

// ---------------------------------------------------------------- helpers: minimal stored zip writer

function zip(files) {
	const locals = [], centrals = [];
	let offset = 0;
	for (const [name, content] of Object.entries(files)) {
		const n = Buffer.from(name), d = Buffer.from(content), c = crc32(d);
		const lh = Buffer.alloc(30);
		lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(c, 14);
		lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
		const ch = Buffer.alloc(46);
		ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(c, 16);
		ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(n.length, 28);
		ch.writeUInt32LE(offset, 42);
		locals.push(lh, n, d);
		centrals.push(ch, n);
		offset += lh.length + n.length + d.length;
	}
	const cd = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, end]);
}

const bundleJar = (name, version, extra = "") => zip({ "META-INF/MANIFEST.MF": `Manifest-Version: 1.0\r\nBundle-SymbolicName: ${name};singleton:=true\r\nBundle-Version: ${version}\r\n${extra}\r\n`, "a.txt": extra });
const plainJar = () => zip({ "META-INF/MANIFEST.MF": "Manifest-Version: 1.0\r\n\r\n" });

function seedIndex() {
	return {
		format: "lucee-bundle-index", formatVersion: 1, generated: "x", lookup: {}, aliases: {},
		decisions: { centralIdenticalLive404: "central" },
		bundles: {
			"redis.extension": {
				"3.0.0.46": { status: "resolved", url: "https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar", sha1: "a".repeat(40), size: 1, source: "lucee-services" },
				"4.1.0.4": { status: "pending-upload", url: null, sha1: sha1(bundleJar("redis.extension", "4.1.0.4")), size: 1, source: "bundle-cache", target: "https://maven.lucee-services.com/org/lucee/redis.extension/4.1.0.4/redis.extension-4.1.0.4.jar" }
			},
			log4j: { latest: { status: "resolved", url: "https://repo1.maven.org/maven2/log4j/log4j/1.2.17/log4j-1.2.17.jar", sha1: "b".repeat(40), size: 1, source: "maven-central", latest: true } }
		},
		notFound: { "joda-time": { "2.12.7": { liveStatus: 404, reason: "x" } }, cfspreadsheet: { "3.0.1": { liveStatus: 404 } } },
		counts: {}
	};
}

// ---------------------------------------------------------------- pure functions

test("seed file is the approved Central-all index and is valid", () => {
	const idx = JSON.parse(readFileSync(DEFAULT_SEED, "utf8"));
	assert.deepEqual(validateIndex(idx), []);
	assert.equal(idx.decisions.centralIdenticalLive404, "central");
	const c = countIndex(idx);
	assert.equal(c.pending, 772);
	assert.equal(c.notFound, 35);
});

test("validateIndex rejects broken files", () => {
	assert.throws(() => validateIndex({}), /invalid bundle index/);
	const a = seedIndex(); a.bundles.log4j.latest.url = "http://insecure";
	assert.throws(() => validateIndex(a), /without an https url/);
	const b = seedIndex(); b.bundles.log4j.latest.url = "https://x/y.jar?serverSecurityKey=1";
	assert.throws(() => validateIndex(b), /query string/);
	const c = seedIndex(); c.bundles["redis.extension"]["4.1.0.4"].status = "weird";
	assert.throws(() => validateIndex(c), /unknown status/);
});

test("mergeEntry follows FORMAT.md section 7", () => {
	const idx = seedIndex();
	const cand = (s) => ({ url: `https://maven.lucee-services.com/${s}`, sha1: "c".repeat(40), size: 3, source: "lucee-services" });
	// resolved entries are left alone
	const before = JSON.stringify(idx.bundles["redis.extension"]["3.0.0.46"]);
	assert.equal(mergeEntry(idx, "redis.extension", "3.0.0.46", cand("x")).action, "kept");
	assert.equal(JSON.stringify(idx.bundles["redis.extension"]["3.0.0.46"]), before);
	// case-insensitive name: no second key
	assert.equal(mergeEntry(idx, "REDIS.EXTENSION", "3.0.0.46", cand("x")).action, "kept");
	assert.equal(idx.bundles["REDIS.EXTENSION"], undefined);
	// pending with the same bytes becomes resolved
	const same = { ...cand("p"), sha1: idx.bundles["redis.extension"]["4.1.0.4"].sha1 };
	assert.equal(mergeEntry(idx, "redis.extension", "4.1.0.4", same).action, "resolved-pending");
	assert.equal(idx.bundles["redis.extension"]["4.1.0.4"].status, "resolved");
	// a known miss that is now published becomes a hit and leaves notFound
	assert.equal(mergeEntry(idx, "joda-time", "2.12.7", cand("j")).action, "added-was-notFound");
	assert.equal(idx.notFound["joda-time"], undefined);
	// a new pair
	assert.equal(mergeEntry(idx, "new.bundle", "1.0.0", cand("n")).action, "added");
	assert.equal(idx.bundles["new.bundle"]["1.0.0"].url, "https://maven.lucee-services.com/n");
	assert.deepEqual(validateIndex(idx), []);
});

test("mergeEntry keeps a pending entry whose bytes differ", () => {
	const idx = seedIndex();
	const r = mergeEntry(idx, "redis.extension", "4.1.0.4", { url: "https://maven.lucee-services.com/x", sha1: "d".repeat(40), size: 1, source: "lucee-services" });
	assert.equal(r.action, "pending-differs");
	assert.equal(idx.bundles["redis.extension"]["4.1.0.4"].status, "pending-upload");
});

test("batch list parsing (CSV and JSON, as upload-maven-jar)", () => {
	assert.deepEqual(parseBatch("artifactId,version,jar_url\nspymemcached,2.12.3.0001,https://x/a.jar\n# c\n\"a,b\",1.0,https://x/b.jar,https://x/b.pom\n").map((e) => [e.artifactId, e.version]), [["spymemcached", "2.12.3.0001"], ["a,b", "1.0"]]);
	assert.deepEqual(parseBatch('[{"artifactId":"x","version":"1","jar_url":"https://x"}]').map((e) => e.artifactId), ["x"]);
	assert.throws(() => parseBatch("a,b"), /fields/);
});

test("input coordinates and raw search paths", () => {
	assert.equal(inputUrl("org.lucee:redis.extension:4.1.0.4", "jar"), "https://maven.lucee-services.com/org/lucee/redis.extension/4.1.0.4/redis.extension-4.1.0.4.jar");
	assert.equal(inputUrl("org.lucee:redis-extension:4.2.0.6", "lex"), "https://maven.lucee-services.com/org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
	assert.throws(() => inputUrl("http://x/y.jar", "jar"), /https/);
	const m = { log4j: { group: "log4j", artifact: "log4j" } };
	assert.deepEqual(rawSearchPaths("log4j", "1.2.17", m), ["log4j/log4j/1.2.17/log4j-1.2.17.jar", "org/lucee/log4j/1.2.17/log4j-1.2.17.jar"]);
	assert.deepEqual(rawSearchPaths("org.lucee.axis.extension", "1.0", {}), [
		"org/lucee/axis/extension/1.0/extension-1.0.jar",
		"org/lucee/axis-extension/1.0/axis-extension-1.0.jar",
		"org/lucee/axis.extension/1.0/axis.extension-1.0.jar",
		"org/lucee/org.lucee.axis.extension/1.0/org.lucee.axis.extension-1.0.jar"]);
	assert.deepEqual(mavenCoordsOfPath("maven/com/fasterxml/jackson/core/jackson-core/2.12.7/jackson-core-2.12.7.jar"), { groupId: "com.fasterxml.jackson.core", artifactId: "jackson-core", version: "2.12.7" });
	assert.equal(mavenCoordsOfPath("jars/a-1.0.jar"), null);
});

test("bundles of a .lex: jars/ and maven/ layouts, plain jars skipped", () => {
	const lex = zip({
		"META-INF/MANIFEST.MF": "Manifest-Version: 1.0\r\n",
		"jars/a-1.0.jar": bundleJar("a", "1.0"),
		"maven/org/example/b/2.0/b-2.0.jar": bundleJar("org.example.b", "2.0"),
		"maven/org/lucee/redis/4.2.0.6/redis-4.2.0.6.jar": plainJar(),
		"maven/org/example/b/2.0/b-2.0.pom": "<x/>"
	});
	assert.deepEqual(bundlesOfLexAll(lex).map((b) => `${b.name}@${b.version}`).sort(), ["a@1.0", "org.example.b@2.0"]);
});

// ---------------------------------------------------------------- network lookups with a fake fetch

function fakeFetch(map) {
	return async (url) => (map[url] ? { status: 200, body: Buffer.from(map[url]) } : { status: 404, body: null });
}

test("locateBundle: published URL first, then the provider's raw search order", async () => {
	const f = fakeFetch({
		"https://repo1.maven.org/maven2/c/1.0/c-1.0.jar": "central",
		"https://maven.lucee-services.com/org/lucee/c/1.0/c-1.0.jar": "lucee",
		"https://maven.lucee-services.com/org/lucee/up/1.0/up-1.0.jar": "uploaded"
	});
	const a = await locateBundle("c", "1.0", { mappings: {}, fetchUrl: f });
	assert.equal(a.source, "maven-central");
	const b = await locateBundle("up", "1.0", { mappings: {}, published: "https://maven.lucee-services.com/org/lucee/up/1.0/up-1.0.jar", fetchUrl: f });
	assert.equal(b.body.toString(), "uploaded");
	assert.equal(await locateBundle("nowhere", "1.0", { mappings: {}, fetchUrl: f }), null);
	const m = await locateBundle("org.example.b", "2.0", { mappings: {}, maven: { groupId: "org.example", artifactId: "b", version: "2.0" }, fetchUrl: fakeFetch({ "https://repo1.maven.org/maven2/org/example/b/2.0/b-2.0.jar": "mvn" }) });
	assert.equal(m.body.toString(), "mvn");
});

test("latest: mapped names from Maven Central, others from org/lucee metadata", async () => {
	const f = fakeFetch({
		"https://repo1.maven.org/maven2/log4j/log4j/maven-metadata.xml": "<metadata><versioning><latest>1.2.17</latest></versioning></metadata>",
		"https://maven.lucee-services.com/org/lucee/log4j/maven-metadata.xml": "<metadata><versioning><release>1.0.0.6-BETA</release></versioning></metadata>",
		"https://maven.lucee-services.com/org/lucee/org.lucee.oracle/maven-metadata.xml": "<metadata><versioning><latest>23.26.0.0-ojdbc11</latest><release>23.26.0.0-ojdbc11</release></versioning></metadata>"
	});
	const m = { log4j: { group: "log4j", artifact: "log4j" } };
	assert.equal(await latestVersion("log4j", m, f), "1.2.17");
	assert.equal(await latestVersion("org.lucee.oracle", m, f), "23.26.0.0-ojdbc11");
	const idx = seedIndex();
	const r = await refreshLatest(idx, "log4j", { mappings: m, fetchUrl: f });
	assert.equal(r.action, "latest-unchanged");
	assert.equal(await refreshLatest(idx, "redis.extension", { mappings: m, fetchUrl: f }), null);
});

// ---------------------------------------------------------------- end to end on a local file, network stubbed

test("run: add, resolve pending, publish a missing jar, idempotent second run, dry run writes nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bundle-index-"));
	const indexFile = join(dir, "index.json");
	writeFileSync(indexFile, serializeIndex(seedIndex()));
	const joda = bundleJar("joda-time", "2.12.7");
	const redis = bundleJar("redis.extension", "4.1.0.4");
	const only = bundleJar("only.in.lex", "1.0.0");
	const lex = zip({ "META-INF/MANIFEST.MF": "Manifest-Version: 1.0\r\n", "maven/joda-time/joda-time/2.12.7/joda-time-2.12.7.jar": joda, "jars/only.in.lex-1.0.0.jar": only });
	const lexFile = join(dir, "x.lex"), redisFile = join(dir, "redis.jar");
	writeFileSync(lexFile, lex); writeFileSync(redisFile, redis);

	const realFetch = globalThis.fetch;
	const net = {
		"https://repo1.maven.org/maven2/joda-time/joda-time/2.12.7/joda-time-2.12.7.jar": joda,
		"https://maven.lucee-services.com/org/lucee/redis.extension/4.1.0.4/redis.extension-4.1.0.4.jar": redis
	};
	globalThis.fetch = async (url) => {
		const u = String(url);
		return net[u] ? new Response(net[u], { status: 200 }) : new Response("", { status: 404 });
	};
	const logs = [];
	const log = (m) => logs.push(m);
	try {
		const dry = await run(parseArgs(["--index-file", indexFile, "--lex", lexFile, "--jar", redisFile, "--dry-run"]), {}, log);
		assert.equal(dry.changed, true);
		assert.deepEqual(JSON.parse(readFileSync(indexFile, "utf8")), seedIndex(), "dry run must not write");

		const first = await run(parseArgs(["--index-file", indexFile, "--lex", lexFile, "--jar", redisFile]), {}, log);
		assert.equal(first.failed, 0);
		const idx = JSON.parse(readFileSync(indexFile, "utf8"));
		assert.equal(idx.bundles["joda-time"]["2.12.7"].url, "https://repo1.maven.org/maven2/joda-time/joda-time/2.12.7/joda-time-2.12.7.jar");
		assert.equal(idx.notFound["joda-time"], undefined);
		assert.equal(idx.bundles["redis.extension"]["4.1.0.4"].status, "resolved");
		const o = idx.bundles["only.in.lex"]["1.0.0"];
		assert.equal(o.url, "https://maven.lucee-services.com/org/lucee/only.in.lex/1.0.0/only.in.lex-1.0.0.jar");
		assert.equal(o.sha1, sha1(only));
		assert.equal(o.source, "lucee-services-upload");
		assert.deepEqual(validateIndex(idx), []);

		const snapshot = readFileSync(indexFile, "utf8");
		const second = await run(parseArgs(["--index-file", indexFile, "--lex", lexFile, "--jar", redisFile]), {}, log);
		assert.equal(second.changed, false);
		assert.equal(readFileSync(indexFile, "utf8"), snapshot, "second run changes nothing");

		// --no-publish-missing leaves a bundle without a public jar out of the index
		const idx2 = join(dir, "index2.json");
		writeFileSync(idx2, serializeIndex(seedIndex()));
		const lex2 = join(dir, "y.lex");
		writeFileSync(lex2, zip({ "jars/other-1.0.jar": bundleJar("other.only.lex", "1.0") }));
		const r3 = await run(parseArgs(["--index-file", idx2, "--lex", lex2, "--no-publish-missing"]), {}, log);
		assert.equal(r3.rows[0].action, "no-public-jar");
		assert.equal(JSON.parse(readFileSync(idx2, "utf8")).bundles["other.only.lex"], undefined);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("run: seeds a missing index from the seed file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bundle-index-"));
	const indexFile = join(dir, "index.json");
	const r = await run(parseArgs(["--index-file", indexFile]), {}, () => {});
	assert.equal(r.seeded, true);
	assert.ok(existsSync(indexFile));
	const idx = JSON.parse(readFileSync(indexFile, "utf8"));
	assert.equal(idx.decisions.centralIdenticalLive404, "central");
});

test("run: refuses an index that keeps the Central-identical bundles as 404", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bundle-index-"));
	const indexFile = join(dir, "index.json");
	const idx = seedIndex(); idx.decisions.centralIdenticalLive404 = "keep-404";
	writeFileSync(indexFile, serializeIndex(idx));
	await assert.rejects(run(parseArgs(["--index-file", indexFile]), {}, () => {}), /centralIdenticalLive404/);
});

test("FileStore write detects a concurrent change (optimistic lock)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bundle-index-"));
	const f = join(dir, "i.json");
	const s = new FileStore(f);
	assert.equal((await s.read()).text, null);
	assert.equal(await s.write("a", null), true);
	assert.equal(await s.write("b", null), false, "created in between");
	const { etag } = await s.read();
	writeFileSync(f, "c");
	assert.equal(await s.write("d", etag), false, "changed in between");
});

test("a real run without R2 credentials needs --dry-run", async () => {
	await assert.rejects(run(parseArgs([]), {}, () => {}), /R2 credentials missing/);
});

test("strongEtag turns a weak ETag into the strong form used by If-Match", () => {
	assert.equal(strongEtag('W/"abc123"'), '"abc123"');
	assert.equal(strongEtag('"abc123"'), '"abc123"');
	assert.equal(strongEtag("abc123"), '"abc123"');
	assert.equal(strongEtag(null), null);
});

test("R2Store reads the index uncompressed and writes it back with If-Match on the strong ETag", async () => {
	const cfg = { endpoint: "https://r2.example.invalid", bucket: "lucee-artifacts", accessKeyId: "k", secretAccessKey: "s", prefix: "" };
	const store = new R2Store(cfg, "bundles/index.json");
	const calls = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ method: init.method, headers: init.headers });
		if (init.method === "GET") return new Response('{"bundles":{}}', { status: 200, headers: { etag: 'W/"e1"' } });
		return new Response("", { status: 200 });
	};
	try {
		const { text, etag } = await store.read();
		assert.equal(text, '{"bundles":{}}');
		assert.equal(etag, '"e1"');
		assert.equal(calls[0].headers["accept-encoding"], "identity");
		assert.equal(await store.write('{"bundles":{}}', etag), true);
		assert.equal(calls[1].headers["if-match"], '"e1"');
		assert.equal(calls[1].headers["if-none-match"], undefined);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("run: adds the Hibernate aliases to an existing index once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bundle-index-hibernate-"));
	try {
		const indexFile = join(dir, "index.json");
		const start = seedIndex();
		start.aliases = { "image.extension": ["org.lucee.image.extension"] };
		writeFileSync(indexFile, serializeIndex(start));

		const dry = await run(parseArgs(["--index-file", indexFile, "--dry-run"]), {}, () => {});
		assert.equal(dry.changed, true);
		assert.deepEqual(JSON.parse(readFileSync(indexFile, "utf8")), start);

		await run(parseArgs(["--index-file", indexFile]), {}, () => {});
		const idx = JSON.parse(readFileSync(indexFile, "utf8"));
		assert.deepEqual(idx.aliases, {
			"image.extension": ["org.lucee.image.extension"],
			"hibernate.extension": ["org.lucee.hibernate.extension"],
			"org.lucee.hibernate.extension": ["hibernate.extension"]
		});
		assert.deepEqual(idx.bundles, start.bundles);

		const again = await run(parseArgs(["--index-file", indexFile]), {}, () => {});
		assert.equal(again.changed, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
