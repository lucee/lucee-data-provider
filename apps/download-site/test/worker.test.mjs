import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";

const files = {
	"core.json": { schema: 1, versions: [
		{ v: "7.1.2.195", t: "release", d: "2026-11-20", g: ["jar", "express"], m: "central", x: ["jar", "light"] },
		{ v: "6.2.4.24", t: "release", d: "2026-01-10", g: [], m: "central", x: ["jar", "light"] },
		{ v: "8.0.1.165-SNAPSHOT", t: "snapshot", d: "2026-12-09", m: "sonatype", s: "20261209.014405-1", x: ["jar", "light", "zero", "lco"] }
	] },
	"extensions/org.lucee/redis-extension.json": { versions: [{ v: "4.2.0.6", m: "central" }, { v: "4.3.0.1-SNAPSHOT", t: "snapshot", m: "sonatype", s: "20261109.081314-1" }] }
};

function env() {
	return {
		DATA: {
			async get(key) {
				if (!(key in files)) return null;
				const text = JSON.stringify(files[key]);
				return { body: text, httpEtag: '"e"', json: async () => JSON.parse(text), writeHttpMetadata: (h) => h.set("content-type", "application/json") };
			}
		},
		ASSETS: { async fetch(req) { return new Response(`asset ${new URL(req.url).pathname}`, { headers: { "content-type": "text/html" } }); } }
	};
}
const get = (path, method = "GET") => worker.fetch(new Request(`https://download.lucee.org${path}`, { method }), env());

test("pages of the current site are served from the static shells", async () => {
	assert.equal(await (await get("/versions.cfm?type=snapshot")).text(), "asset /versions");
	assert.equal(await (await get("/index.cfm")).text(), "asset /");
	assert.equal((await get("/nope")).status, 404);
	assert.equal((await get("/", "POST")).status, 405);
	assert.equal(await (await get("/healthcheck")).text(), "OK");
});

test("no download.cfm endpoint: 404 like any unknown path", async () => {
	assert.equal((await get("/download.cfm?version=7.1.2.195&type=jar")).status, 404);
	assert.equal((await get("/download.cfm?groupId=org.lucee&artifactId=redis-extension")).status, 404);
});

test("data files and version links", async () => {
	const r = await get("/data/core.json");
	assert.equal(r.status, 200);
	assert.equal(r.headers.get("access-control-allow-origin"), "*");
	assert.equal((await get("/data/../secret")).status, 404);
	assert.equal((await get("/data/missing.json")).status, 404);
	const html = await (await get("/versionlinks.cfm?version=7.1.2.195")).text();
	assert.match(html, /href="https:\/\/github\.com\/lucee\/Lucee\/releases\/download\/7\.1\.2\.195\/lucee-express-7\.1\.2\.195\.zip"/);
});
