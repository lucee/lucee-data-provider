import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { planFor } from "../src/keys";
import { ruleFor } from "../src/rules";
import { ROOT_LISTING_KEY } from "../src/config";
import { bridgePathFor } from "../src/index";
import { CENTRAL, GITHUB, NO_CACHE, ORIGIN, S3, SECRETS, bindings, call, calls, mockFetch, requests, resetState } from "./helpers";

const S3_ON = { ...SECRETS, ...NO_CACHE } as const;

/** what S3 sends with an object: x-amz-* headers that must never reach a client */
function s3Object(body: string, extra: Record<string, string> = {}): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"content-length": String(new TextEncoder().encode(body).byteLength),
			"content-type": "application/zip",
			etag: '"0123456789abcdef0123456789abcdef"',
			"last-modified": "Tue, 27 Oct 2026 16:21:27 GMT",
			"x-amz-request-id": "REQ123",
			"x-amz-version-id": "v1",
			server: "AmazonS3",
			...extra
		}
	});
}

beforeEach(async () => {
	await resetState();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("redirect rules of the legacy distribution", () => {
	const config = loadConfig(bindings());

	it("/artifacts/<path> is a permanent redirect to artifacts.lucee.org without the prefix", async () => {
		mockFetch({});
		const res = await call("/artifacts/org-lucee-ajax-extension.png");
		expect(res.status).toBe(301);
		expect(res.headers.get("location")).toBe("https://artifacts.lucee.org/org-lucee-ajax-extension.png");
		expect(res.headers.get("cache-control")).toBe("max-age=31536000");
		expect(calls).toEqual([]);
		const nested = await call("/artifacts/a/b.png?x=1");
		expect(nested.headers.get("location")).toBe("https://artifacts.lucee.org/a/b.png");
	});

	it.each([
		["org/lucee/lucee/7.0.0.395/lucee-7.0.0.395.jar", `${GITHUB}7.0.0.395/lucee-7.0.0.395.jar`],
		["org/lucee/lucee/7.0.0.395/lucee-7.0.0.395-light.jar", `${GITHUB}7.0.0.395/lucee-light-7.0.0.395.jar`],
		["org/lucee/lucee/7.0.0.395/lucee-7.0.0.395-zero.jar", `${GITHUB}7.0.0.395/lucee-zero-7.0.0.395.jar`],
		["org/lucee/lucee/8.0.0.310-RC/lucee-8.0.0.310-RC.jar", `${GITHUB}8.0.0.310/lucee-8.0.0.310-RC.jar`],
		["org/lucee/lucee/9.9.9.9/lucee-9.9.9.9.jar", `${GITHUB}9.9.9.9/lucee-9.9.9.9.jar`]
	])("Lucee 7+ core jar %s redirects to its GitHub Release asset, unchecked", async (path, location) => {
		mockFetch({});
		const res = await call("/" + path);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(location);
		expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
		expect(calls).toEqual([]);
	});

	it("older core jars redirect to Maven Central when Central has the file", async () => {
		const path = "org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar";
		mockFetch({ [CENTRAL + path]: "jar" });
		const res = await call("/" + path);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(CENTRAL + path);
		expect(calls).toEqual([`HEAD ${CENTRAL + path}`]);
	});

	it("older core jars Central does not have are served from the bucket", async () => {
		const path = "org/lucee/lucee/5.0.0.252/lucee-5.0.0.252-light.jar";
		await bindings().ARTIFACTS.put(path, "light jar");
		mockFetch({});
		const res = await call("/" + path);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("light jar");
		expect(calls).toEqual([`HEAD ${CENTRAL + path}`]);
	});

	it("lucee-express-<v>.zip redirects to the GitHub Release when it has the asset (tag = full version)", async () => {
		const asset = `${GITHUB}6.2.4.21-RC/lucee-express-6.2.4.21-RC.zip`;
		mockFetch({ [asset]: "zip" });
		const res = await call("/lucee-express-6.2.4.21-RC.zip");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(asset);
	});

	it("no redirect for SNAPSHOT jars, poms, lco, war and other jars", () => {
		for (const key of [
			"org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.jar",
			"org/lucee/lucee/6.2.2.91/lucee-6.2.2.91.pom",
			"org/lucee/lucee/7.0.0.395/lucee-7.0.0.395.lco",
			"org/lucee/lucee/7.0.0.395/lucee-7.0.0.395.war",
			"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-javadoc.jar",
			"lucee-light-7.0.0.395.jar",
			"lucee-7.0.0.395.jar",
			"org/lucee/redis-extension/3.0.0.54/redis-extension-3.0.0.54.lex"
		]) {
			expect(ruleFor(config, key, key).kind, key).toBe("none");
		}
	});
});

describe("key plan in the shared bucket", () => {
	it.each([
		["lucee-light-6.2.0.321.jar", "org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar", ["org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar", "lucee-light-6.2.0.321.jar"]],
		["6.2.0.321.lco", "org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.lco", ["org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.lco", "6.2.0.321.lco"]],
		[
			"lucee-light-7.1.4.1-SNAPSHOT.jar",
			"snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT-light.jar",
			["snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT-light.jar", "org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT-light.jar", "lucee-light-7.1.4.1-SNAPSHOT.jar"]
		],
		// the bucket has other bytes under the Maven name: kept apart
		["forgebox-5.2.5.20.zip", "forgebox-5.2.5.20.zip", ["forgebox-5.2.5.20.zip"]],
		// checksums name the file inside
		["lucee-7.1.4.1-SNAPSHOT.jar.sha256", "snapshots/lucee-7.1.4.1-SNAPSHOT.jar.sha256", ["snapshots/lucee-7.1.4.1-SNAPSHOT.jar.sha256", "lucee-7.1.4.1-SNAPSHOT.jar.sha256"]],
		["lucee-6.2.2.91-linux-x64-installer.run", "lucee-6.2.2.91-linux-x64-installer.run", ["lucee-6.2.2.91-linux-x64-installer.run"]],
		["org/lucee/redis-extension/3.0.0.54/redis-extension-3.0.0.54.lex", "org/lucee/redis-extension/3.0.0.54/redis-extension-3.0.0.54.lex", ["org/lucee/redis-extension/3.0.0.54/redis-extension-3.0.0.54.lex"]],
		[
			"org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco",
			"snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco",
			["snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco", "org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco"]
		]
	])("%s is stored as %s", (key, writeKey, readKeys) => {
		const plan = planFor(key, "snapshots/");
		expect(plan.storable).toBe(true);
		expect(plan.writeKey).toBe(writeKey);
		expect(plan.readKeys).toEqual(readKeys);
	});

	it.each(["org/lucee/lucee/maven-metadata.xml", "org/lucee/lucee/7.1.4.1-SNAPSHOT/maven-metadata.xml", "org/lucee/", "robots.txt", "lucee.xml", "issues.json"])(
		"%s can change and is never stored",
		(key) => {
			expect(planFor(key, "snapshots/").storable).toBe(false);
		}
	);
});

describe("serving from R2", () => {
	it("serves a flat name from the Maven-layout object the bridge stored, with the bucket root content type", async () => {
		await bindings().ARTIFACTS.put("org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar", "light jar", { httpMetadata: { contentType: "application/java-archive" } });
		mockFetch({});
		const res = await call("/lucee-light-6.2.0.321.jar?any=query");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("light jar");
		expect(res.headers.get("content-type")).toBe("application/zip");
		expect(res.headers.get("accept-ranges")).toBe("bytes");
		expect(res.headers.get("etag")).toBeTruthy();
		expect(calls).toEqual([]);
	});

	it("answers HEAD, Range and conditional requests from R2", async () => {
		await bindings().ARTIFACTS.put("org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.lco", "0123456789");
		mockFetch({});
		const head = await call("/6.2.0.321.lco", { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe("10");
		const range = await call("/6.2.0.321.lco", { headers: { range: "bytes=2-4" } });
		expect(range.status).toBe(206);
		expect(await range.text()).toBe("234");
		expect(range.headers.get("content-range")).toBe("bytes 2-4/10");
		const etag = head.headers.get("etag")!;
		const conditional = await call("/6.2.0.321.lco", { headers: { "if-none-match": etag } });
		expect(conditional.status).toBe(304);
		expect(calls).toEqual([]);
	});
});

describe("R2 miss", () => {
	it("reads S3 by the flat key and stores the file under the Maven-layout key", async () => {
		mockFetch({ [`${S3}lucee-light-6.2.2.91.jar`]: s3Object("light from s3") });
		const res = await call("/lucee-light-6.2.2.91.jar", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("light from s3");
		expect(res.headers.get("x-amz-request-id")).toBeNull();
		expect(res.headers.get("server")).toBeNull();
		const stored = await bindings().ARTIFACTS.get("org/lucee/lucee/6.2.2.91/lucee-6.2.2.91-light.jar");
		expect(await stored?.text()).toBe("light from s3");
		expect(await bindings().ARTIFACTS.head("lucee-light-6.2.2.91.jar")).toBeNull();
		// signed request to S3 (the hop header is only sent to the HTTP upstream, not to S3)
		const s3 = requests.find((r) => r.url.startsWith(S3))!;
		expect(s3.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
		expect(s3.headers.has("x-lucee-cdn-hop")).toBe(false);
		expect(s3.headers.get("accept-encoding")).toBe("identity");
	});

	it("stores SNAPSHOT files below the SNAPSHOT prefix, like the bridge", async () => {
		mockFetch({ [`${S3}7.1.4.1-SNAPSHOT.lco`]: s3Object("lco") });
		const res = await call("/7.1.4.1-SNAPSHOT.lco", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(await bindings().ARTIFACTS.head("snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco")).not.toBeNull();
	});

	it("falls back to the HTTP upstream when S3 refuses, and stores the file", async () => {
		mockFetch({
			[`${S3}lucee-6.2.2.91.war`]: new Response("<Error/>", { status: 403 }),
			[`${ORIGIN}lucee-6.2.2.91.war`]: "war from origin"
		});
		const res = await call("/lucee-6.2.2.91.war", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("war from origin");
		expect(await (await bindings().ARTIFACTS.get("org/lucee/lucee/6.2.2.91/lucee-6.2.2.91.war"))?.text()).toBe("war from origin");
		const origin = requests.find((r) => r.url.startsWith(ORIGIN))!;
		expect(origin.headers.get("x-lucee-cdn-hop")).toBe("1");
	});

	it("uses the HTTP upstream without S3 secrets", async () => {
		mockFetch({ [`${ORIGIN}lucee-6.2.2.91-linux-x64-installer.run`]: "installer" });
		const res = await call("/lucee-6.2.2.91-linux-x64-installer.run", {}, NO_CACHE);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/x-executable");
		expect(await bindings().ARTIFACTS.head("lucee-6.2.2.91-linux-x64-installer.run")).not.toBeNull();
		expect(calls.some((c) => c.includes("amazonaws"))).toBe(false);
	});

	it("a redirect of the HTTP upstream that leaves its host is a miss, not the file", async () => {
		mockFetch({
			[`${ORIGIN}lucee-6.2.2.91.jar`]: () => {
				const res = new Response("from central", { status: 200 });
				Object.defineProperty(res, "redirected", { value: true });
				Object.defineProperty(res, "url", { value: `${CENTRAL}org/lucee/lucee/6.2.2.91/lucee-6.2.2.91.jar` });
				return res;
			}
		});
		const res = await call("/lucee-6.2.2.91.jar", {}, NO_CACHE);
		expect(res.status).toBe(404);
		expect(await bindings().ARTIFACTS.head("org/lucee/lucee/6.2.2.91/lucee-6.2.2.91.jar")).toBeNull();
	});

	it("answers a missing key like the bucket, and remembers it for a while", async () => {
		mockFetch({});
		const res = await call("/nope-1.2.3.4.jar", {}, SECRETS);
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toBe("application/xml");
		expect(await res.text()).toContain("<Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>nope-1.2.3.4.jar</Key>");
		const before = calls.length;
		const again = await call("/nope-1.2.3.4.jar", {}, SECRETS);
		expect(again.status).toBe(404);
		expect(calls.length).toBe(before);
		const head = await call("/nope-1.2.3.4.jar", { method: "HEAD" }, SECRETS);
		expect(head.status).toBe(404);
		expect(await head.text()).toBe("");
	});

	it("HEAD on a miss asks the upstream and stores nothing", async () => {
		mockFetch({ [`${S3}lucee-zero-6.2.2.91.jar`]: s3Object("zero") });
		const res = await call("/lucee-zero-6.2.2.91.jar", { method: "HEAD" }, S3_ON);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-length")).toBe("4");
		expect(await res.text()).toBe("");
		expect(calls).toEqual([`GET ${S3}lucee-zero-6.2.2.91.jar`]);
		expect(requests[0].headers.get("range")).toBe("bytes=0-0");
		expect(await bindings().ARTIFACTS.head("org/lucee/lucee/6.2.2.91/lucee-zero-6.2.2.91.jar")).toBeNull();
	});
});

describe("files that can change", () => {
	it("maven-metadata.xml the bridge does not have comes from S3 and is never stored", async () => {
		mockFetch({ [`${S3}org/lucee/lucee/maven-metadata.xml`]: s3Object("<metadata/>", { "content-type": "application/xml" }) });
		const res = await call("/org/lucee/lucee/maven-metadata.xml", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("<metadata/>");
		expect(res.headers.get("cache-control")).toBeNull();
		expect((await bindings().ARTIFACTS.list()).objects).toEqual([]);
	});

	it("serves the bucket listing at /", async () => {
		mockFetch({ [S3]: new Response("<ListBucketResult/>", { status: 200 }) });
		const res = await call("/", {}, SECRETS);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/xml");
		expect(await res.text()).toBe("<ListBucketResult/>");
	});
});

const BRIDGE = "https://maven.lucee-services.com/";
const R2_ONLY = { ...NO_CACHE, S3_FALLBACK: "false" } as const;

describe("metadata and listings from the Maven bridge", () => {
	it.each([
		["org/lucee/lucee/maven-metadata.xml", "org/lucee/lucee/maven-metadata.xml"],
		["org/lucee/lucee/maven-metadata.xml.sha1", "org/lucee/lucee/maven-metadata.xml.sha1"],
		["org/lucee/lucee/7.1.4.1-SNAPSHOT/maven-metadata.xml", "org/lucee/lucee/7.1.4.1-SNAPSHOT/maven-metadata.xml"],
		["org/lucee/index.html", "org/lucee/"],
		["org/lucee/redis-extension/index.html", "org/lucee/redis-extension/"],
		["org/lucee/lucee/", "org/lucee/lucee/"]
	])("%s is answered by the bridge path %s", (key, path) => {
		expect(bridgePathFor(key)).toBe(path);
	});

	it.each(["robots.txt", "lucee.xml", "org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.pom", "express-templates/index.html", "maven-metadata.xml"])("%s is not a bridge path", (key) => {
		expect(bridgePathFor(key)).toBeUndefined();
	});

	it("serves maven-metadata.xml from the bridge without asking S3", async () => {
		mockFetch({ [BRIDGE + "org/lucee/lucee/maven-metadata.xml"]: new Response("<metadata>r2</metadata>", { headers: { "content-type": "application/xml", "x-extra": "1" } }) });
		const res = await call("/org/lucee/lucee/maven-metadata.xml", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/xml");
		expect(res.headers.get("x-extra")).toBeNull();
		expect(await res.text()).toBe("<metadata>r2</metadata>");
		expect(calls).toEqual(["GET " + BRIDGE + "org/lucee/lucee/maven-metadata.xml"]);
		expect((await bindings().ARTIFACTS.list()).objects).toEqual([]);
	});

	it("serves index.html listings as the bridge directory listing", async () => {
		mockFetch({ [BRIDGE + "org/lucee/"]: new Response("<html>group</html>", { headers: { "content-type": "text/html; charset=utf-8" } }) });
		const res = await call("/org/lucee/index.html", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(await res.text()).toBe("<html>group</html>");
		expect(calls.some((c) => c.includes("amazonaws"))).toBe(false);
	});

	it("HEAD is forwarded as HEAD", async () => {
		mockFetch({ [BRIDGE + "org/lucee/lucee/maven-metadata.xml"]: new Response(null, { headers: { "content-type": "application/xml" } }) });
		const res = await call("/org/lucee/lucee/maven-metadata.xml", { method: "HEAD" }, S3_ON);
		expect(res.status).toBe(200);
		expect(calls).toEqual(["HEAD " + BRIDGE + "org/lucee/lucee/maven-metadata.xml"]);
	});

	it("S3_FALLBACK=false: metadata the bridge does not have is missing, S3 is never asked", async () => {
		mockFetch({ [S3 + "org/lucee/lucee/6.2.0.321/maven-metadata.xml"]: s3Object("<metadata/>") });
		const res = await call("/org/lucee/lucee/6.2.0.321/maven-metadata.xml", {}, { ...SECRETS, ...R2_ONLY });
		expect(res.status).toBe(404);
		expect(await res.text()).toContain("<Code>NoSuchKey</Code>");
		expect(calls).toEqual(["GET " + BRIDGE + "org/lucee/lucee/6.2.0.321/maven-metadata.xml"]);
	});

	it("S3_FALLBACK=false: a failing bridge is a 502", async () => {
		mockFetch({ [BRIDGE + "org/lucee/lucee/maven-metadata.xml"]: new Response("down", { status: 503 }) });
		const res = await call("/org/lucee/lucee/maven-metadata.xml", {}, { ...SECRETS, ...R2_ONLY });
		expect(res.status).toBe(502);
		expect(calls.some((c) => c.includes("amazonaws"))).toBe(false);
	});

	it("never uses a hostname it serves as the bridge", () => {
		expect(loadConfig({ ...bindings(), MAVEN_BRIDGE_URL: "https://cdn.lucee.org/" }).mavenBridgeUrl).toBe("");
		expect(loadConfig({ ...bindings(), MAVEN_BRIDGE_URL: "" }).mavenBridgeUrl).toBe("");
		expect(loadConfig({ ...bindings(), MAVEN_BRIDGE_URL: undefined }).mavenBridgeUrl).toBe(BRIDGE);
	});
});

describe("files without a version and the bucket listing from R2", () => {
	it("serves robots.txt from R2 under its own key", async () => {
		await bindings().ARTIFACTS.put("robots.txt", "User-agent: *", { httpMetadata: { contentType: "text/plain" } });
		mockFetch({});
		const res = await call("/robots.txt", {}, S3_ON);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("User-agent: *");
		expect(calls).toEqual([]);
	});

	it("robots.txt missing in R2 comes from S3 with the fallback, and is missing without it", async () => {
		mockFetch({ [S3 + "robots.txt"]: s3Object("from s3", { "content-type": "text/plain" }) });
		const res = await call("/robots.txt", {}, S3_ON);
		expect(await res.text()).toBe("from s3");
		mockFetch({ [S3 + "robots.txt"]: s3Object("from s3", { "content-type": "text/plain" }) });
		const off = await call("/robots.txt", {}, { ...SECRETS, ...R2_ONLY });
		expect(off.status).toBe(404);
		expect(calls).toEqual([]);
	});

	it("serves the bucket listing from its copy in R2", async () => {
		await bindings().ARTIFACTS.put(ROOT_LISTING_KEY, "<ListBucketResult>copy</ListBucketResult>");
		mockFetch({});
		const res = await call("/", {}, SECRETS);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/xml");
		expect(await res.text()).toBe("<ListBucketResult>copy</ListBucketResult>");
		expect(calls).toEqual([]);
	});

	it("S3_FALLBACK=false without the copy: 502, S3 is never asked", async () => {
		mockFetch({ [S3]: new Response("<ListBucketResult/>", { status: 200 }) });
		const res = await call("/", {}, { ...SECRETS, ...R2_ONLY });
		expect(res.status).toBe(502);
		expect(calls).toEqual([]);
	});
});

describe("S3_FALLBACK=false", () => {
	it("serves what R2 has", async () => {
		await bindings().ARTIFACTS.put("org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.lco", "lco");
		mockFetch({});
		const res = await call("/6.2.0.321.lco", {}, { ...SECRETS, ...R2_ONLY });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("lco");
	});

	it("an R2 miss is a NoSuchKey 404; S3 is never asked and nothing is stored", async () => {
		mockFetch({ [S3 + "lucee-6.2.2.91.jar"]: s3Object("jar") });
		const res = await call("/lucee-6.2.2.91.jar", {}, { ...SECRETS, ...R2_ONLY });
		expect(res.status).toBe(404);
		expect(await res.text()).toContain("<Key>lucee-6.2.2.91.jar</Key>");
		expect(calls.some((c) => c.includes("amazonaws"))).toBe(false);
		expect((await bindings().ARTIFACTS.list()).objects).toEqual([]);
	});
});

describe("loop guard and methods", () => {
	it("refuses requests sent by a lucee-cdn worker", async () => {
		mockFetch({});
		const res = await call("/lucee-light-6.2.0.321.jar", { headers: { "x-lucee-cdn-hop": "1" } });
		expect(res.status).toBe(508);
		expect(calls).toEqual([]);
	});

	it("never uses a hostname it serves as its upstream", async () => {
		mockFetch({});
		for (const upstream of ["https://cdn.lucee.org/", "https://cdn-r2.lucee.org/", "http://cdn-s3.lucee.org/"]) {
			const config = loadConfig({ ...bindings(), CDN_UPSTREAM_URL: upstream, SERVED_HOSTS: "cdn-r2.lucee.org" }, "cdn-r2.lucee.org");
			expect(config.cdnUpstreamUrl, upstream).toBe("");
		}
		expect(loadConfig({ ...bindings(), CDN_UPSTREAM_URL: "https://cdn-s3.lucee.org" }).cdnUpstreamUrl).toBe("https://cdn-s3.lucee.org/");
		const res = await call("/lucee-light-6.2.9.9.jar", {}, { ...NO_CACHE, CDN_UPSTREAM_URL: "https://cdn.lucee.org/" });
		expect(res.status).toBe(502);
		expect(calls.some((c) => c.includes("cdn.lucee.org"))).toBe(false);
	});

	it.each(["POST", "PUT", "DELETE", "OPTIONS"])("%s is not allowed", async (method) => {
		mockFetch({});
		const res = await call("/lucee-light-6.2.0.321.jar", { method });
		expect(res.status).toBe(403);
	});
});
