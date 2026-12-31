import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import worker from "../src/worker.mjs";
import {
	crc32,
	Sha256,
	parseManifest,
	wrapManifestLine,
	updateManifest,
	parseZip,
	readZipEntryBytes,
	buildCustomJar,
	concatParts
} from "../src/jar-builder.mjs";
import {
	PRESETS,
	canonicalRecipeString,
	buildCfConfigSnippet,
	buildPermalink,
	buildRollingPermalink
} from "../public/js/customize-lib.mjs";
import {
	isAllowedArtifactUrl,
	handleCustomJarRequest
} from "../src/custom-jar.mjs";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/** Helper: construct a minimal valid ZIP/JAR buffer with arbitrary entries (STORE or DEFLATE). */
function makeTestZip(entries) {
	const parts = [];
	const cds = [];
	let offset = 0;
	for (const e of entries) {
		const nameBytes = ENC.encode(e.name);
		const raw = e.data instanceof Uint8Array ? e.data : ENC.encode(e.data ?? "");
		const method = e.deflate ? 8 : 0;
		const payload = e.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
		const crc = e.name.endsWith("/") ? 0 : crc32(raw);

		const lfh = new Uint8Array(30 + nameBytes.length);
		const ldv = new DataView(lfh.buffer);
		ldv.setUint32(0, 0x04034b50, true);
		ldv.setUint16(4, 20, true);
		ldv.setUint16(6, 0x0800, true);
		ldv.setUint16(8, method, true);
		ldv.setUint32(14, crc, true);
		ldv.setUint32(18, payload.byteLength, true);
		ldv.setUint32(22, raw.byteLength, true);
		ldv.setUint16(26, nameBytes.length, true);
		lfh.set(nameBytes, 30);

		const cd = new Uint8Array(46 + nameBytes.length);
		const cdv = new DataView(cd.buffer);
		cdv.setUint32(0, 0x02014b50, true);
		cdv.setUint16(4, 20, true);
		cdv.setUint16(6, 20, true);
		cdv.setUint16(8, 0x0800, true);
		cdv.setUint16(10, method, true);
		cdv.setUint32(16, crc, true);
		cdv.setUint32(20, payload.byteLength, true);
		cdv.setUint32(24, raw.byteLength, true);
		cdv.setUint16(28, nameBytes.length, true);
		cdv.setUint32(42, offset, true);
		cd.set(nameBytes, 46);

		parts.push(lfh, payload);
		cds.push(cd);
		offset += lfh.byteLength + payload.byteLength;
	}
	const cdOffset = offset;
	let cdSize = 0;
	for (const cd of cds) { parts.push(cd); cdSize += cd.byteLength; offset += cd.byteLength; }
	const eocd = new Uint8Array(22);
	const edv = new DataView(eocd.buffer);
	edv.setUint32(0, 0x06054b50, true);
	edv.setUint16(8, entries.length, true);
	edv.setUint16(10, entries.length, true);
	edv.setUint32(12, cdSize, true);
	edv.setUint32(16, cdOffset, true);
	parts.push(eocd);
	return concatParts(parts, offset + 22);
}

test("streaming Sha256 matches Node crypto across multi-chunk input", () => {
	const chunks = [
		ENC.encode("hello "),
		ENC.encode("lucee 9 custom jar builder "),
		new Uint8Array(1024).fill(0xab),
		ENC.encode("end")
	];
	const s = new Sha256();
	const nodeHash = createHash("sha256");
	for (const c of chunks) { s.update(c); nodeHash.update(c); }
	assert.equal(s.hex(), nodeHash.digest("hex"));
});

test("manifest parsing, 72-byte UTF-8 wrapping, and updateManifest", () => {
	const wrapped = wrapManifestLine("Lucee-Custom-Permalink", "https://download.lucee.org/customize?core=9.0.0.2286-ALPHA&ext=administrator-extension@1.0.0.9,s3-extension@2.2.0.12&note=ümlaut-🚀-test");
	for (const line of wrapped.split("\r\n")) {
		assert.ok(ENC.encode(line).byteLength <= 72, `Line exceeded 72 UTF-8 bytes: ${line}`);
	}
	const roundTripped = parseManifest(wrapped + "\r\n\r\n");
	assert.equal(
		roundTripped.main.get("Lucee-Custom-Permalink"),
		"https://download.lucee.org/customize?core=9.0.0.2286-ALPHA&ext=administrator-extension@1.0.0.9,s3-extension@2.2.0.12&note=ümlaut-🚀-test"
	);

	const orig = "Manifest-Version: 1.0\r\nLucee-Version: 9.0.0.2286-ALPHA\r\nRequire-Extension: org.lucee:old:1.0.0.0\r\nMinimal-Extension: org.lucee:s3-extension:2.2.0.12:lite\r\n\r\nName: foo\r\nBar: baz\r\n\r\n";
	const updated = updateManifest(orig, {
		requireExtensions: ["org.lucee:administrator-extension:1.0.0.9", "org.lucee:s3-extension:2.2.0.12"],
		recipe: "v1|core=9.0.0.2286-ALPHA|ext=org.lucee:administrator-extension@1.0.0.9,org.lucee:s3-extension@2.2.0.12",
		permalink: "https://download.lucee.org/customize?core=9.0.0.2286-ALPHA&ext=administrator-extension%401.0.0.9%2Cs3-extension%402.2.0.12"
	});
	const parsed = parseManifest(updated);
	assert.equal(parsed.main.get("Lucee-Version"), "9.0.0.2286-ALPHA");
	assert.equal(parsed.main.get("Require-Extension"), "org.lucee:administrator-extension:1.0.0.9,org.lucee:s3-extension:2.2.0.12");
	assert.equal(parsed.main.get("Extensions-Config-Only"), "false");
	assert.match(parsed.rest, /Name: foo/);

	// Empty extensions removes Require-Extension and does not force Extensions-Config-Only
	const minimal = updateManifest(orig, { requireExtensions: [], recipe: "v1|core=9.0.0.2286-ALPHA|ext=" });
	const parsedMin = parseManifest(minimal);
	assert.equal(parsedMin.main.has("Require-Extension"), false);
	assert.equal(parsedMin.main.has("Extensions-Config-Only"), false);
});

test("buildCustomJar preserves existing entries without recompression, strips signatures, and bundles .lex + extensions/.index", async () => {
	const classPayload = ENC.encode("CAFEBABE-simulated-class-bytecode-repeated-repeated-repeated");
	const baseJar = makeTestZip([
		{ name: "META-INF/" },
		{ name: "META-INF/MANIFEST.MF", data: "Manifest-Version: 1.0\r\nLucee-Version: 9.0.0.2286-ALPHA\r\n\r\n", deflate: true },
		{ name: "META-INF/SIGNER.SF", data: "sig-file" },
		{ name: "META-INF/SIGNER.RSA", data: "sig-rsa" },
		{ name: "extensions/" },
		{ name: "extensions/.index", data: "old.lex;\n" },
		{ name: "extensions/old.lex", data: "old-lex-bytes" },
		{ name: "lucee/Main.class", data: classPayload, deflate: true }
	]);

	const origMain = parseZip(baseJar).find((e) => e.name === "lucee/Main.class");
	const lexA = ENC.encode("PK-fake-admin-lex-bytes");
	const lexB = ENC.encode("PK-fake-s3-lex-bytes");

	const built = await buildCustomJar(baseJar, {
		extensions: [
			{ groupId: "org.lucee", artifactId: "administrator-extension", version: "1.0.0.9", bytes: lexA },
			{ groupId: "org.lucee", artifactId: "s3-extension", version: "2.2.0.12", bytes: lexB }
		],
		recipe: "v1|core=9.0.0.2286-ALPHA|ext=org.lucee:administrator-extension@1.0.0.9,org.lucee:s3-extension@2.2.0.12",
		permalink: "https://download.lucee.org/customize?core=9.0.0.2286-ALPHA"
	});

	const outBytes = concatParts(built.parts, built.totalBytes);
	assert.equal(built.sha256, createHash("sha256").update(outBytes).digest("hex"));

	const outEntries = parseZip(outBytes);
	const names = outEntries.map((e) => e.name);
	assert.equal(names.includes("META-INF/SIGNER.SF"), false);
	assert.equal(names.includes("META-INF/SIGNER.RSA"), false);
	assert.equal(names.includes("extensions/old.lex"), false);
	assert.ok(names.includes("extensions/mvn_org.lucee_administrator-extension_1.0.0.9.lex"));
	assert.ok(names.includes("extensions/mvn_org.lucee_s3-extension_2.2.0.12.lex"));
	assert.ok(names.includes("extensions/.index"));

	// Existing deflated entry kept byte-for-byte without recompression
	const outMain = outEntries.find((e) => e.name === "lucee/Main.class");
	assert.equal(outMain.method, 8);
	assert.equal(outMain.crc32, origMain.crc32);
	assert.deepEqual(outMain.data, origMain.data);

	// .lex files stored uncompressed (STORE=0)
	const outLexA = outEntries.find((e) => e.name === "extensions/mvn_org.lucee_administrator-extension_1.0.0.9.lex");
	assert.equal(outLexA.method, 0);
	assert.deepEqual(outLexA.data, lexA);

	// extensions/.index matches Lucee 9 format
	const outIndex = DEC.decode(await readZipEntryBytes(outEntries.find((e) => e.name === "extensions/.index")));
	assert.equal(outIndex, "mvn_org.lucee_administrator-extension_1.0.0.9.lex;mvn_org.lucee_s3-extension_2.2.0.12.lex;\n");

	// Manifest updated
	const outMf = parseManifest(DEC.decode(await readZipEntryBytes(outEntries.find((e) => e.name === "META-INF/MANIFEST.MF"))));
	assert.equal(outMf.main.get("Require-Extension"), "org.lucee:administrator-extension:1.0.0.9,org.lucee:s3-extension:2.2.0.12");
	assert.equal(outMf.main.get("Extensions-Config-Only"), "false");
});

test("canonical recipe, SSRF allowlist, and scriptable snippets", () => {
	const r1 = canonicalRecipeString("9.0.0.2286-ALPHA", [
		{ groupId: "org.lucee", artifactId: "s3-extension", version: "2.2.0.12" },
		{ groupId: "org.lucee", artifactId: "administrator-extension", version: "1.0.0.9" }
	]);
	const r2 = canonicalRecipeString("9.0.0.2286-ALPHA", [
		{ groupId: "org.lucee", artifactId: "administrator-extension", version: "1.0.0.9" },
		{ groupId: "org.lucee", artifactId: "s3-extension", version: "2.2.0.12" }
	]);
	assert.equal(r1, r2);

	assert.equal(isAllowedArtifactUrl("https://github.com/lucee/Lucee/releases/download/9.0.0.2286/lucee-9.0.0.2286-ALPHA.jar"), true);
	assert.equal(isAllowedArtifactUrl("https://repo1.maven.org/maven2/org/lucee/s3-extension/2.2.0.12/s3-extension-2.2.0.12.lex"), true);
	assert.equal(isAllowedArtifactUrl("https://evil.example.com/lucee.jar"), false);
	assert.equal(isAllowedArtifactUrl("http://169.254.169.254/latest/meta-data/"), false);

	const cf = JSON.parse(buildCfConfigSnippet([{ groupId: "org.lucee", artifactId: "s3-extension", version: "2.2.0.12" }]));
	assert.deepEqual(cf, { extensions: [{ maven: "org.lucee:s3-extension:2.2.0.12" }] });

	assert.match(buildPermalink("https://download.lucee.org", { core: "9.0.0.2286-ALPHA", extensions: [] }), /^https:\/\/download\.lucee\.org\/customize\?core=9\.0\.0\.2286-ALPHA/);
	assert.match(buildRollingPermalink("https://download.lucee.org", { coreMinor: "9.0", preset: "web" }), /preset=web/);
	assert.ok(PRESETS.full.extensions.length > PRESETS.web.extensions.length);
});

test("HTTP handler: /api/custom-jar builds, caches in R2, serves .sha256, redirects rolling URLs, and enforces rate limit + validation", async () => {
	const baseJar = makeTestZip([
		{ name: "META-INF/" },
		{ name: "META-INF/MANIFEST.MF", data: "Manifest-Version: 1.0\r\nLucee-Version: 9.0.0.2286-ALPHA\r\n\r\n" },
		{ name: "lucee/Core.class", data: "core-bytes", deflate: true }
	]);
	const s3Lex = ENC.encode("s3-lex-payload");

	const dataFiles = {
		"core.json": {
			schema: 1,
			versions: [
				{ v: "9.0.0.2286-ALPHA", t: "alpha", d: "2026-12-23", g: ["jar"] },
				{ v: "7.1.2.195", t: "release", d: "2026-11-20", g: ["jar"] }
			]
		},
		"extensions.json": {
			schema: 1,
			extensions: [
				{ g: "org.lucee", a: "s3-extension", name: "S3 Resource Extension", latest: "2.2.0.12" }
			]
		},
		"extensions/org.lucee/s3-extension.json": {
			versions: [
				{ v: "2.2.0.12", m: "central" },
				{ v: "2.2.0.13-RC", m: "lucee" }
			]
		}
	};

	const r2Store = new Map();
	let upstreamFetches = 0;
	let rateLimitAllow = true;

	const env = {
		DATA: {
			async get(key) {
				if (r2Store.has(key)) {
					const v = r2Store.get(key);
					return { body: v, size: v.byteLength ?? v.length, httpEtag: '"r2"', writeHttpMetadata() {} };
				}
				if (!(key in dataFiles)) return null;
				const text = JSON.stringify(dataFiles[key]);
				return { body: text, httpEtag: '"e"', json: async () => JSON.parse(text), writeHttpMetadata() {} };
			},
			async put(key, val) {
				r2Store.set(key, typeof val === "string" ? ENC.encode(val) : new Uint8Array(val));
			}
		},
		CUSTOM_JAR_LIMITER: {
			async limit() { return { success: rateLimitAllow }; }
		},
		ASSETS: { async fetch(req) { return new Response(`asset ${new URL(req.url).pathname}`); } }
	};

	const readData = async (e, k) => (k in dataFiles ? dataFiles[k] : null);
	const mockFetch = async (url) => {
		upstreamFetches++;
		if (url.endsWith("lucee-9.0.0.2286-ALPHA.jar")) return new Response(baseJar, { status: 200 });
		if (url.endsWith("s3-extension-2.2.0.12.lex")) return new Response(s3Lex, { status: 200 });
		return new Response("Not found", { status: 404 });
	};

	// /customize.cfm routes to static /customize
	const pageRes = await worker.fetch(new Request("https://download.lucee.org/customize.cfm"), env);
	assert.equal(await pageRes.text(), "asset /customize");

	// Validation: rejects Lucee 7.1, unknown extension, prerelease without opt-in
	assert.equal((await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=7.1.2.195"), env, readData, mockFetch)).status, 400);
	assert.equal((await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0.0.2286-ALPHA&ext=nope@1.0"), env, readData, mockFetch)).status, 404);
	assert.equal((await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.13-RC"), env, readData, mockFetch)).status, 400);

	// Rolling URL redirects to pinned canonical URL
	const rollRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0&ext=s3"), env, readData, mockFetch);
	assert.equal(rollRes.status, 302);
	assert.match(rollRes.headers.get("location"), /core=9\.0\.0\.2286-ALPHA&ext=s3-extension%402\.2\.0\.12/);

	// Recipe JSON endpoint
	const recRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar/recipe?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.12"), env, readData, mockFetch);
	assert.equal(recRes.status, 200);
	const rec = await recRes.json();
	assert.equal(rec.core, "9.0.0.2286-ALPHA");
	assert.equal(rec.extensions.length, 1);
	assert.equal(rec.manifestChanges["Extensions-Config-Only"], "false");

	// Rate limit blocks uncached build
	rateLimitAllow = false;
	const rlRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.12"), env, readData, mockFetch);
	assert.equal(rlRes.status, 429);
	assert.equal(rlRes.headers.get("retry-after"), "60");

	// Allow build -> MISS, builds and caches in R2
	rateLimitAllow = true;
	const missRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.12"), env, readData, mockFetch);
	assert.equal(missRes.status, 200);
	assert.equal(missRes.headers.get("x-lucee-custom-cache"), "MISS");
	assert.equal(upstreamFetches, 2);
	const jarBuf = new Uint8Array(await missRes.arrayBuffer());
	const actualSha = createHash("sha256").update(jarBuf).digest("hex");

	// Second request -> HIT from R2 even if rate limiter would reject new builds
	rateLimitAllow = false;
	const hitRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.12"), env, readData, mockFetch);
	assert.equal(hitRes.status, 200);
	assert.equal(hitRes.headers.get("x-lucee-custom-cache"), "HIT");
	assert.equal(upstreamFetches, 2);

	// .sha256 endpoint serves matching checksum line from R2 cache
	const shaRes = await handleCustomJarRequest(new Request("https://download.lucee.org/api/custom-jar.sha256?core=9.0.0.2286-ALPHA&ext=s3@2.2.0.12"), env, readData, mockFetch);
	assert.equal(shaRes.status, 200);
	assert.equal(shaRes.headers.get("x-lucee-custom-cache"), "HIT");
	const shaText = await shaRes.text();
	assert.ok(shaText.startsWith(`${actualSha}  lucee-9.0.0.2286-ALPHA-custom-`));
});
