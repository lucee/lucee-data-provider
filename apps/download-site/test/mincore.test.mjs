import { test } from "node:test";
import assert from "node:assert/strict";
import { fillMinCore, manifestMinCore, cleanMinCore, minCoreBudget } from "../generator/extensions.mjs";
import { extensionMinCore, versionMinCore } from "../public/js/lib.mjs";

test("Requires Lucee header prefers the latest final release over a newer snapshot", () => {
	const d = {
		minCore: "7.1.0.0", metaVersion: "2.0.0.3-SNAPSHOT",
		versions: [
			{ v: "2.0.0.3-SNAPSHOT", t: "snapshot", minCore: "7.1.0.0" },
			{ v: "2.0.0.2", t: "release", minCore: "6.2.0.1" },
			{ v: "1.0.0.1", t: "release", minCore: "5.3.0.36" }
		]
	};
	assert.equal(extensionMinCore(d), "6.2.0.1");
	// no final release has a value: newest RC / snapshot that has one
	assert.equal(extensionMinCore({ versions: [
		{ v: "1.0.0.3-SNAPSHOT", t: "snapshot", minCore: "7.0.0.1" },
		{ v: "1.0.0.2-RC", t: "rc", minCore: "6.2.0.1" }
	] }), "7.0.0.1");
	// latest final release without a value: the next final release that has one
	assert.equal(extensionMinCore({ versions: [
		{ v: "4.0.0.15", t: "release", minCore: "" },
		{ v: "3.0.2.29", t: "release", minCore: "5.0.0.150" }
	] }), "5.0.0.150");
	// backfill not finished for the releases yet: keep the current header
	assert.equal(extensionMinCore({ minCore: "7.0.2.86", versions: [
		{ v: "3.1.0.9-SNAPSHOT", t: "snapshot", minCore: "7.0.2.86" },
		{ v: "3.1.0.7", t: "release" }
	] }), "7.0.2.86");
	// index generated before per-version values
	assert.equal(extensionMinCore({ minCore: "5.0.0.1", metaVersion: "1.0", versions: [{ v: "1.0", t: "release" }] }), "5.0.0.1");
});

test("Requires Lucee row uses the per-version value, old index files fall back to the newest version", () => {
	const d = { minCore: "7.0.2.86", metaVersion: "3.1.0.9-SNAPSHOT" };
	assert.equal(versionMinCore(d, { v: "3.1.0.9-SNAPSHOT" }), "7.0.2.86");
	assert.equal(versionMinCore(d, { v: "3.1.0.7" }), "");
	assert.equal(versionMinCore(d, { v: "3.0.0.15", minCore: "5.3.0.36" }), "5.3.0.36");
	assert.equal(versionMinCore(d, { v: "3.1.0.9-SNAPSHOT", minCore: "" }), "");
});

test("minimum Lucee version values lose stray quotes", () => {
	assert.equal(manifestMinCore({ "lucee-core-version": "\u00225.0.0.150\u201d" }), "5.0.0.150");
	assert.equal(manifestMinCore({ "Lucee-Core-Version": "7.0.2.86" }), "7.0.2.86");
	assert.equal(cleanMinCore("5.0.0.150\ufffd"), "5.0.0.150");
	assert.equal(manifestMinCore({}), "");
});

test("per-version minimum Lucee version is cached in the detail file and read again only when missing", async () => {
	// no network: versions whose value is cached, seeded or over budget are not read
	const prev = { metaVersion: "2.0.0.3-SNAPSHOT", minCore: "7.1.0.0", versions: [
		{ v: "2.0.0.3-SNAPSHOT", t: "snapshot", s: "a" },
		{ v: "2.0.0.2", t: "release" }
	] };
	const prevEntries = new Map(prev.versions.map((e) => [e.v, e]));
	let versions = [{ v: "2.0.0.3-SNAPSHOT", t: "snapshot", s: "a", m: "sonatype" }, { v: "2.0.0.2", t: "release" }, { v: "2.0.0.1", t: "release" }];
	let budget = minCoreBudget(0);
	await fillMinCore("org.lucee", "x", versions, prev, prevEntries, { budget });
	assert.equal(versions[0].minCore, "7.1.0.0"); // seeded from the previous top-level value
	assert.equal(versions[1].minCore, undefined);
	assert.equal(budget.deferred, 2);
	assert.equal(budget.read, 0);

	// second run: stored values are reused, nothing is read
	const prev2 = { metaVersion: "2.0.0.3-SNAPSHOT", minCore: "6.0.0.0", versions: [
		{ v: "2.0.0.3-SNAPSHOT", t: "snapshot", s: "a", minCore: "7.1.0.0" },
		{ v: "2.0.0.2", t: "release", minCore: "6.0.0.0" },
		{ v: "2.0.0.1", t: "release", minCore: "" }
	] };
	versions = [{ v: "2.0.0.3-SNAPSHOT", t: "snapshot", s: "a", m: "sonatype" }, { v: "2.0.0.2", t: "release" }, { v: "2.0.0.1", t: "release" }];
	budget = minCoreBudget(10);
	await fillMinCore("org.lucee", "x", versions, prev2, new Map(prev2.versions.map((e) => [e.v, e])), { budget });
	assert.deepEqual(versions.map((e) => e.minCore), ["7.1.0.0", "6.0.0.0", ""]);
	assert.equal(budget.read, 0);
	assert.equal(budget.deferred, 0);

	// the manifest of the newest version read in this run is reused
	versions = [{ v: "2.0.0.4", t: "release" }];
	budget = minCoreBudget(10);
	await fillMinCore("org.lucee", "x", versions, null, new Map(), { budget, latestManifest: { "lucee-core-version": "7.0.0.1" }, latest: "2.0.0.4" });
	assert.equal(versions[0].minCore, "7.0.0.1");
	assert.equal(budget.read, 0);
});
