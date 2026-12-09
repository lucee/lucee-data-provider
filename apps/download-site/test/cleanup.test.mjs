import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirStore } from "../generator/store.mjs";
import { ownedPart, planCleanup } from "../generator/cleanup.mjs";

const json = (o) => ({ body: Buffer.from(JSON.stringify(o)) });

async function prevDir(files) {
	const dir = await mkdtemp(join(tmpdir(), "dl-cleanup-"));
	for (const [k, v] of Object.entries(files)) {
		await mkdir(join(dir, k, ".."), { recursive: true });
		await writeFile(join(dir, k), v);
	}
	return dir;
}

test("only keys of the index belong to a part", () => {
	assert.equal(ownedPart("core.json"), "core");
	assert.equal(ownedPart("extensions/org.lucee/crypto-extension.json"), "extensions");
	assert.equal(ownedPart("logos/org-lucee-crypto-extension.png"), "extensions");
	assert.equal(ownedPart("changelog/7.1.json"), "changelog");
	assert.equal(ownedPart("lucli.json"), "lucli");
	assert.equal(ownedPart("manifest.json"), "");
	assert.equal(ownedPart("status.json"), "");
	assert.equal(ownedPart("other/file.txt"), "");
});

test("stale files are deleted, referenced logos and foreign keys stay", async () => {
	const dir = await prevDir({
		"core.json": "{}", "extensions.json": "{}", "extensions/org.lucee/redis-extension.json": "{}",
		"extensions/org.lucee/crypto-extension.json": "{}", "logos/org-lucee-redis-extension.png": "x",
		"logos/org-lucee-crypto-extension.png": "x", "lucli.json": "{}", "changelog/7.1.json": "{}", "other/file.txt": "x"
	});
	const source = new DirStore(dir);
	const outputs = new Map([
		["core.json", json({})],
		["extensions.json", json({ extensions: [{ g: "org.lucee", a: "redis-extension", image: "/data/logos/org-lucee-redis-extension.png" }] })],
		["extensions/org.lucee/redis-extension.json", json({})],
		["lucli.json", json({})],
		["changelog/7.1.json", json({})]
	]);
	const plan = await planCleanup({ source, outputs, prevManifest: null, parts: ["core", "extensions", "lucli", "changelog"], status: { parts: {} }, errors: [] });
	assert.deepEqual(plan.candidates, ["extensions/org.lucee/crypto-extension.json", "logos/org-lucee-crypto-extension.png"]);
	const manifest = { files: { "extensions/org.lucee/crypto-extension.json": "a" } };
	await plan.apply({ target: source, source, dryRun: false, manifest, log: () => {} });
	const left = await source.list();
	assert.ok(!left.includes("extensions/org.lucee/crypto-extension.json"));
	assert.ok(!left.includes("logos/org-lucee-crypto-extension.png"));
	assert.ok(left.includes("logos/org-lucee-redis-extension.png"));
	assert.ok(left.includes("other/file.txt"));
	assert.deepEqual(manifest.files, {});
});

test("a dry run only logs, a failed or skipped part is not cleaned", async () => {
	const dir = await prevDir({ "changelog/9.0.json": "{}", "extensions/org.lucee/crypto-extension.json": "{}", "core.json": "{}" });
	const source = new DirStore(dir);
	const outputs = new Map([["core.json", json({})]]);
	const logs = [];
	const plan = await planCleanup({
		source, outputs, prevManifest: null, parts: ["core", "extensions"],
		status: { parts: { extensions: { failed: "no extension list" } } }, errors: []
	});
	assert.deepEqual(plan.candidates, []);
	assert.deepEqual(Object.keys(plan.skipped).sort(), ["changelog", "extensions"]);
	await plan.apply({ target: source, source, dryRun: true, manifest: { files: {} }, log: (m) => logs.push(m) });
	assert.ok((await source.list()).includes("changelog/9.0.json"));

	const plan2 = await planCleanup({ source, outputs, prevManifest: null, parts: ["core", "extensions", "changelog"], status: { parts: {} }, errors: [] });
	assert.deepEqual(plan2.candidates, ["changelog/9.0.json", "extensions/org.lucee/crypto-extension.json"]);
	await plan2.apply({ target: source, source, dryRun: true, manifest: { files: {} }, log: (m) => logs.push(m) });
	assert.ok((await source.list()).includes("changelog/9.0.json"));
	assert.match(logs.join("\n"), /dry run\): would delete 2 file/);
});
