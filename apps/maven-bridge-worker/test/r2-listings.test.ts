import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checksumOfText } from "../src/checksum";
import { call, calls, CDN, mockFetch, resetState, type Route } from "./helpers";

async function putMaven(key: string, body = "x"): Promise<void> {
	await (env as unknown as { ARTIFACTS: R2Bucket }).ARTIFACTS.put(key, body);
}

const UPSTREAM_SNAPSHOT = `<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>org.lucee</groupId>
  <artifactId>redis-extension</artifactId>
  <version>9.9.9.9-SNAPSHOT</version>
  <versioning>
    <snapshotVersions>
      <snapshotVersion>
        <extension>lex</extension>
        <value>9.9.9.9-SNAPSHOT</value>
      </snapshotVersion>
    </snapshotVersions>
  </versioning>
</metadata>`;

function routes(): Record<string, Route | string> {
	return {
		[CDN + "org/lucee/redis-extension/index.html"]: "<html>upstream artifact listing</html>",
		[CDN + "org/lucee/redis-extension/9.9.9.9-SNAPSHOT/maven-metadata.xml"]: UPSTREAM_SNAPSHOT,
		[CDN + "org/lucee/redis-extension/maven-metadata.xml"]:
			"<metadata><versioning><versions><version>9.9.9.9-SNAPSHOT</version></versions></versioning></metadata>"
	};
}

const upstreamCalls = () => calls.filter((c) => c.includes(CDN));

beforeEach(async () => {
	await resetState();
});

afterEach(() => {
	mockFetch({});
});

describe("r2 mode: listings and version metadata from R2", () => {
	it("lists the versions of an artifact from R2 without asking the upstream", async () => {
		mockFetch(routes());
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
		await putMaven("snapshots/org/lucee/redis-extension/4.3.0.1-SNAPSHOT/redis-extension-4.3.0.1-SNAPSHOT.lex");
		const res = await call("/org/lucee/redis-extension/", {}, { METADATA_SOURCE: "r2" });
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain('href="4.2.0.6/"');
		expect(html).toContain('href="4.3.0.1-SNAPSHOT/"');
		expect(html).not.toContain("upstream artifact listing");
		expect(upstreamCalls()).toEqual([]);
	});

	it("answers 404 for the listing of an artifact that is not in R2, without asking the upstream", async () => {
		mockFetch(routes());
		const res = await call("/org/lucee/redis-extension/", {}, { METADATA_SOURCE: "r2" });
		expect(res.status).toBe(404);
		expect(upstreamCalls()).toEqual([]);
	});

	it("lists the files of a version from R2", async () => {
		mockFetch(routes());
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.pom");
		const res = await call("/org/lucee/redis-extension/4.2.0.6/", {}, { METADATA_SOURCE: "r2" });
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain('href="redis-extension-4.2.0.6.lex"');
		expect(html).toContain('href="redis-extension-4.2.0.6.pom"');
		expect(html).not.toContain('href="maven-metadata.xml"');
		const missing = await call("/org/lucee/redis-extension/1.0.0.0/", {}, { METADATA_SOURCE: "r2" });
		expect(missing.status).toBe(404);
		expect(upstreamCalls()).toEqual([]);
	});

	it("builds the SNAPSHOT version metadata from the files in R2, with checksums", async () => {
		mockFetch(routes());
		const v = "4.3.0.1-SNAPSHOT";
		const dir = "snapshots/org/lucee/lucee/" + v + "/lucee-" + v;
		await putMaven(dir + ".jar");
		await putMaven(dir + "-light.jar");
		await putMaven(dir + ".lco");
		await putMaven(dir + ".jar.sha1", "abc");
		const res = await call("/org/lucee/lucee/" + v + "/maven-metadata.xml", {}, { METADATA_SOURCE: "r2" });
		expect(res.status).toBe(200);
		const xml = await res.text();
		expect(xml).toContain("<version>" + v + "</version>");
		expect(xml).toContain("<extension>jar</extension>");
		expect(xml).toContain("<classifier>light</classifier>");
		expect(xml).toContain("<extension>lco</extension>");
		expect(xml).not.toContain("<extension>sha1</extension>");
		const sha1 = await call("/org/lucee/lucee/" + v + "/maven-metadata.xml.sha1", {}, { METADATA_SOURCE: "r2" });
		expect(sha1.status).toBe(200);
		expect(await sha1.text()).toBe(await checksumOfText(xml, "sha1"));
		expect(upstreamCalls()).toEqual([]);
	});

	it("answers 404 for version metadata of a release version and of a SNAPSHOT missing from R2", async () => {
		mockFetch(routes());
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
		const release = await call("/org/lucee/redis-extension/4.2.0.6/maven-metadata.xml", {}, { METADATA_SOURCE: "r2" });
		expect(release.status).toBe(404);
		const missing = await call("/org/lucee/redis-extension/9.9.9.9-SNAPSHOT/maven-metadata.xml", {}, { METADATA_SOURCE: "r2" });
		expect(missing.status).toBe(404);
		expect(upstreamCalls()).toEqual([]);
	});

	it("merge still reads the artifact listing and SNAPSHOT version metadata from the upstream", async () => {
		mockFetch(routes());
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
		const listing = await call("/org/lucee/redis-extension/", {}, { METADATA_SOURCE: "merge" });
		expect(await listing.text()).toContain("upstream artifact listing");
		const meta = await call("/org/lucee/redis-extension/9.9.9.9-SNAPSHOT/maven-metadata.xml", {}, { METADATA_SOURCE: "merge" });
		expect(meta.status).toBe(200);
		expect(await meta.text()).toContain("<value>9.9.9.9-SNAPSHOT</value>");
		expect(upstreamCalls().length).toBeGreaterThan(0);
	});
});

describe("retired mcp-extension", () => {
	for (const mode of ["merge", "r2"]) {
		it("answers 404 for every mcp-extension path without an upstream fetch (" + mode + ")", async () => {
			mockFetch({
				[CDN + "org/lucee/mcp-extension/maven-metadata.xml"]: "<metadata/>",
				[CDN + "org/lucee/mcp-extension/index.html"]: "<html/>"
			});
			for (const path of [
				"/org/lucee/mcp-extension/maven-metadata.xml",
				"/org/lucee/mcp-extension/maven-metadata.xml.sha1",
				"/org/lucee/mcp-extension/",
				"/org/lucee/mcp-extension/1.0.0.1/maven-metadata.xml",
				"/org/lucee/mcp-extension/1.0.0.1/mcp-extension-1.0.0.1.lex"
			]) {
				const res = await call(path, {}, { METADATA_SOURCE: mode });
				expect(res.status, path).toBe(404);
			}
			expect(upstreamCalls()).toEqual([]);
		});
	}

	it("leaves mcp-extension out of the generated group index", async () => {
		mockFetch(routes());
		await putMaven("org/lucee/mcp-extension/1.0.0.1/mcp-extension-1.0.0.1.lex");
		await putMaven("org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
		const index = await call("/org/lucee/", {}, { METADATA_SOURCE: "r2" });
		const html = await index.text();
		expect(html).toContain('href="redis-extension/"');
		expect(html).not.toContain("mcp-extension/");
	});
});
