import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";

const files = {
	"core.json": { schema: 1, versions: [
		{ v: "7.1.2.195", t: "release", d: "2026-11-20", g: ["jar", "express"], m: "central", x: ["jar", "light"] },
		{ v: "6.2.4.24", t: "release", d: "2026-01-10", g: ["win64", "war"], m: "central", x: ["jar", "light"] },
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

test("download.cfm redirects like the current site", async () => {
	let r = await get("/download.cfm?version=7.1.2.195&type=jar");
	assert.equal(r.status, 302);
	assert.equal(r.headers.get("location"), "https://github.com/lucee/Lucee/releases/download/7.1.2.195/lucee-7.1.2.195.jar");
	r = await get("/download.cfm?version=6.2.4.24&type=light");
	assert.equal(r.headers.get("location"), "https://repo1.maven.org/maven2/org/lucee/lucee/6.2.4.24/lucee-6.2.4.24-light.jar");
	r = await get("/download.cfm?version=6.2.4.24&type=zero");
	assert.equal(r.status, 404);
	r = await get("/download.cfm?groupId=org.lucee&artifactId=redis-extension");
	assert.equal(r.headers.get("location"), "https://repo1.maven.org/maven2/org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
	r = await get("/download.cfm?version=8.0.1.165-SNAPSHOT&type=light");
	assert.equal(r.headers.get("location"), "https://central.sonatype.com/repository/maven-snapshots/org/lucee/lucee/8.0.1.165-SNAPSHOT/lucee-8.0.1.165-20261209.014405-1-light.jar");
	r = await get("/download.cfm?groupId=org.lucee&artifactId=redis-extension&version=4.3.0.1-SNAPSHOT");
	assert.equal(r.headers.get("location"), "https://central.sonatype.com/repository/maven-snapshots/org/lucee/redis-extension/4.3.0.1-SNAPSHOT/redis-extension-4.3.0.1-20261109.081314-1.lex");
	// a snapshot that is not listed has no stable URL
	assert.equal((await get("/download.cfm?groupId=org.lucee&artifactId=redis-extension&version=4.3.0.0-SNAPSHOT")).status, 404);
	assert.equal((await get("/download.cfm?version=8.0.1.1-SNAPSHOT&type=jar")).status, 404);
	// legacy calls of external clients: any parameter order, release types of the GitHub release, extensions without version
	r = await get("/download.cfm?type=jar&version=6.2.4.24");
	assert.equal(r.headers.get("location"), "https://repo1.maven.org/maven2/org/lucee/lucee/6.2.4.24/lucee-6.2.4.24.jar");
	r = await get("/download.cfm?type=win64&version=6.2.4.24");
	assert.equal(r.headers.get("location"), "https://github.com/lucee/Lucee/releases/download/6.2.4.24/lucee-6.2.4.24-windows-x64-installer.exe");
	r = await get("/download.cfm?version=6.2.4.24&type=war");
	assert.equal(r.headers.get("location"), "https://github.com/lucee/Lucee/releases/download/6.2.4.24/lucee-6.2.4.24.war");
	assert.equal((await get("/download.cfm")).status, 400);
	assert.equal((await get("/download.cfm?groupId=org.lucee&artifactId=../x")).status, 400);
	assert.equal((await get("/download.cfm?groupId=org.lucee&artifactId=unknown-extension")).status, 404);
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

test("every download.cfm response is marked deprecated (RFC 9745), no Sunset", async () => {
	for (const path of [
		"/download.cfm?version=7.1.2.195&type=jar",
		"/download.cfm?groupId=org.lucee&artifactId=redis-extension",
		"/download.cfm?version=6.2.4.24&type=zero",
		"/download.cfm",
		"/download.cfm?groupId=org.lucee&artifactId=unknown-extension"
	]) {
		const r = await get(path);
		assert.equal(r.headers.get("deprecation"), "@1796860800", path);
		assert.equal(r.headers.get("link"), '<https://download.lucee.org/>; rel="deprecation"', path);
		assert.equal(r.headers.get("sunset"), null, path);
	}
	// the other routes are not marked
	assert.equal((await get("/versionlinks.cfm?version=7.1.2.195")).headers.get("deprecation"), null);
});
