import { test } from "node:test";
import assert from "node:assert/strict";
import { metadataVersions, groupArtifacts, snapshotFiles, pomInfo, snapshotStamps, lastUpdated } from "../generator/maven.mjs";
import { sanitizeLucli } from "../generator/lucli.mjs";
import { splitByMinor } from "../generator/changelog.mjs";
import { mergeVersions, isSettled, RECHECK_HOURS, snapshotEntry } from "../generator/core.mjs";
import { sortExtensionVersions, resolvePomImage, logoKey, hostedLogoUrl } from "../generator/extensions.mjs";
import { parseManifest, manifestValue } from "../generator/lex.mjs";
import { changedKeys, sha256, jsonBody } from "../generator/generate.mjs";

test("maven metadata parsing", () => {
	const xml = `<metadata><groupId>org.lucee</groupId><artifactId>lucee</artifactId><versioning><latest>7.1.2.195</latest>
		<versions><version>6.2.4.24</version><version>7.1.2.195</version></versions><lastUpdated>20261201101010</lastUpdated></versioning></metadata>`;
	assert.deepEqual(metadataVersions(xml), ["6.2.4.24", "7.1.2.195"]);
	assert.deepEqual(metadataVersions(""), []);
	assert.deepEqual(groupArtifacts(`<metadata><artifacts><artifact><artifactId>redis-extension</artifactId></artifact><artifact><artifactId>s3-extension</artifactId></artifact></artifacts></metadata>`), ["redis-extension", "s3-extension"]);
	const snap = snapshotFiles(`<metadata><versioning><lastUpdated>20261208093000</lastUpdated><snapshotVersions>
		<snapshotVersion><classifier>light</classifier><extension>jar</extension><value>8.0.1.165-SNAPSHOT</value><updated>20261208093000</updated></snapshotVersion>
		<snapshotVersion><extension>jar</extension><value>8.0.1.165-SNAPSHOT</value><updated>20261208093000</updated></snapshotVersion>
		</snapshotVersions></versioning></metadata>`);
	assert.equal(snap.lastUpdated, "20261208093000");
	assert.deepEqual(snap.files.map((f) => f.classifier || f.extension), ["light", "jar"]);
});

test("pom info ignores dependency names", () => {
	const p = pomInfo(`<project><name>Redis Cache</name><description>A &amp; B</description>
		<dependencies><dependency><name>other</name></dependency></dependencies>
		<properties><image>./logo.png</image><lucee-core-version>6.2.0.1</lucee-core-version></properties></project>`);
	assert.deepEqual(p, { name: "Redis Cache", description: "A & B", properties: { image: "./logo.png", "lucee-core-version": "6.2.0.1" } });
	assert.equal(pomInfo(""), null);
});

test("manifest parsing joins continuation lines and strips quotes", () => {
	const m = parseManifest('Manifest-Version: 1.0\r\nName: "Redis\r\n  Cache"\r\nid: 60772C12-F179-D555-8E2CD2B4F7428718\r\n\r\nName: other\r\n');
	assert.equal(m.Name, "Redis Cache");
	assert.equal(manifestValue(m, "ID"), "60772C12-F179-D555-8E2CD2B4F7428718");
	assert.equal(manifestValue(m, "missing"), "");
});

test("lucli sanitize drops anything that is not a plain version/file name", () => {
	const r = sanitizeLucli({
		latestRelease: "0.6.1", latestSnapshot: "0.7.0.33-SNAPSHOT",
		releases: [{ version: "0.6.1", assets: ["lucli-0.6.1-linux", "../x", "<script>"] }, { version: "bad version" }],
		snapshots: [{ version: "0.7.0.33-SNAPSHOT" }, { version: "javascript:1" }]
	});
	assert.deepEqual(r, { latestRelease: "0.6.1", latestSnapshot: "0.7.0.33-SNAPSHOT", releases: [{ version: "0.6.1", prerelease: false, assets: ["lucli-0.6.1-linux"] }], snapshots: [{ version: "0.7.0.33-SNAPSHOT" }] });
	assert.equal(sanitizeLucli({ releases: [] }), null);
	assert.equal(sanitizeLucli(null), null);
});

test("changelog split per minor keeps only fix versions of that minor", () => {
	const versions = ["8.0.0.310", "7.1.2.195", "7.1.2.190", "7.0.6.10"];
	const out = splitByMinor(versions, [
		{ key: "LDEV-10", type: "Bug", summary: "x", fixVersions: ["7.1.2.195", "8.0.0.310"] },
		{ key: "LDEV-9", type: "Bug", summary: "y", fixVersions: ["7.0.6.10"] }
	]);
	assert.deepEqual(Object.keys(out).sort(), ["7.0", "7.1", "8.0"]);
	assert.deepEqual(out["7.1"].tickets, [{ key: "LDEV-10", type: "Bug", summary: "x", fixVersions: ["7.1.2.195"] }]);
	assert.deepEqual(out["7.0"].tickets.map((t) => t.key), ["LDEV-9"]);
});

test("core version merge and recheck", () => {
	assert.deepEqual(mergeVersions(["7.1.2.195", "8.0.0.310-SNAPSHOT"], ["7.1.2.195", "6.2.4.24"]), ["8.0.0.310-SNAPSHOT", "7.1.2.195", "6.2.4.24"]);
	const now = Date.parse("2026-12-09T10:00:00Z");
	assert.equal(isSettled({ v: "1" }, now), true);
	assert.equal(isSettled(undefined, now), false);
	assert.equal(isSettled({ pending: true, checked: new Date(now - 3600_000).toISOString() }, now), true);
	assert.equal(isSettled({ pending: true, checked: new Date(now - (RECHECK_HOURS + 1) * 3600_000).toISOString() }, now), false);
});

test("extension helpers", () => {
	assert.deepEqual(sortExtensionVersions(["1.0.0.1", "1.0.0.10", "2.0.0.1-ALPHA", "1.0.0.10-RC"]), ["1.0.0.10", "1.0.0.10-RC", "1.0.0.1"]);
	assert.deepEqual(sortExtensionVersions(["2.0.0.1-ALPHA"]), ["2.0.0.1-ALPHA"]);
	const lex = "https://maven.lucee-services.com/org/lucee/x/1.0/x-1.0.lex";
	assert.equal(resolvePomImage("./img/logo.png", lex), "https://maven.lucee-services.com/org/lucee/x/1.0/logo.png");
	assert.equal(resolvePomImage("javascript:alert(1)", lex), "");
	assert.equal(logoKey("org.lucee", "redis-extension"), "logos/org-lucee-redis-extension.png");
	assert.equal(hostedLogoUrl("org.lucee", "redis-extension"), "https://artifacts.lucee.org/org-lucee-redis-extension.png");
});

test("only changed files are reported for upload", () => {
	const a = jsonBody({ a: 1 });
	const b = jsonBody({ b: 2 });
	const outputs = new Map([["a.json", { body: a }], ["b.json", { body: b }]]);
	assert.deepEqual(changedKeys(outputs, { files: { "a.json": sha256(a) } }), ["b.json"]);
	assert.deepEqual(changedKeys(outputs, null), ["a.json", "b.json"]);
});

const SNAPSHOT_XML = (v, files) => `<metadata><groupId>org.lucee</groupId><artifactId>lucee</artifactId><version>${v}</version><versioning>
	<snapshot><timestamp>20261209.014405</timestamp><buildNumber>1</buildNumber></snapshot><lastUpdated>20261209014405</lastUpdated><snapshotVersions>
	${files.map(([c, x, val]) => `<snapshotVersion>${c ? `<classifier>${c}</classifier>` : ""}<extension>${x}</extension><value>${val}</value><updated>20261209014405</updated></snapshotVersion>`).join("")}
	</snapshotVersions></versioning></metadata>`;

test("snapshot stamps from the Central snapshot repository metadata", () => {
	const xml = SNAPSHOT_XML("8.0.1.165-SNAPSHOT", [
		["", "jar", "8.0.1.165-20261209.014405-1"], ["light", "jar", "8.0.1.165-20261209.014405-1"], ["", "lco", "8.0.1.165-20261209.014405-1"],
		["sources", "jar", "8.0.1.165-20261209.014405-1"], ["", "pom", "8.0.1.165-20261209.014405-1"], ["zero", "jar", "8.0.1.165-SNAPSHOT"]
	]);
	assert.equal(lastUpdated(xml), "20261209014405");
	assert.deepEqual(snapshotStamps(xml, "8.0.1.165"), {
		".jar": "20261209.014405-1", "light.jar": "20261209.014405-1", ".lco": "20261209.014405-1", "sources.jar": "20261209.014405-1", ".pom": "20261209.014405-1"
	});
	// a value without a stamp is not a usable file name
	assert.deepEqual(snapshotEntry("8.0.1.165-SNAPSHOT", xml), {
		v: "8.0.1.165-SNAPSHOT", t: "snapshot", d: "2026-12-09", m: "sonatype", x: ["jar", "light", "lco"], s: "20261209.014405-1"
	});
	const mixed = snapshotEntry("8.0.0.0-SNAPSHOT", SNAPSHOT_XML("8.0.0.0-SNAPSHOT", [["", "jar", "8.0.0.0-20261109.191433-31"], ["zero", "jar", "8.0.0.0-20261108.101010-30"]]));
	assert.deepEqual(mixed.s, { jar: "20261109.191433-31", zero: "20261108.101010-30" });
	assert.equal(mixed.d, "2026-11-09");
	const none = snapshotEntry("7.1.4.1-SNAPSHOT", null);
	assert.equal(none.pending, true);
	assert.deepEqual(none.x, []);
});
