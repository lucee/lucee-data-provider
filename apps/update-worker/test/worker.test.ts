import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LEGACY_ORIGIN,
	MAVEN_BRIDGE,
	SAMPLE_INDEX,
	bindings,
	call,
	calls,
	mockFetch,
	putBundleIndex,
	requests,
	resetState,
} from "./helpers";

beforeEach(async () => {
	await resetState();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("static routes, probes, and all 5 hostnames", () => {
	it.each([
		"https://update.lucee.org",
		"https://extension.lucee.org",
		"https://release.lucee.org",
		"https://snapshot.lucee.org",
		"https://stable.lucee.org",
	])("serves / and /robots.txt natively on %s", async (host) => {
		mockFetch({});
		const root = await call("/", {}, {}, host);
		expect(root.status).toBe(200);
		expect(await root.text()).toBe("Lucee Extension Provider");

		const robots = await call("/robots.txt", {}, {}, host);
		expect(robots.status).toBe(200);
		expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
		expect(calls).toEqual([]);
	});

	it("serves operational probes and rejects /download and unknown paths", async () => {
		mockFetch({});
		expect((await call("/healthcheck/")).status).toBe(200);
		expect(await (await call("/healthcheck/")).text()).toBe("OK");
		expect(await (await call("/ready/")).text()).toBe("READY");
		expect(await (await call("/warmup/")).text()).toBe("warming");

		expect((await call("/download/?type=releases")).status).toBe(404);
		expect((await call("/wp-login.php")).status).toBe(404);
		expect(calls).toEqual([]);
	});
});

describe("OSGi bundle download route (/rest/update/provider/download/{bundle}/{version})", () => {
	it("redirects resolved bundles (pinned 86400s, latest 300s), accepts trailing slash and HEAD/OPTIONS", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		mockFetch({});

		const res = await call("/rest/update/provider/download/redis.extension/3.0.0.46/?allowRedirect=true&serverSecurityKey=SECRET");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			"https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar"
		);
		expect(res.headers.get("cache-control")).toBe("public, max-age=86400");

		const headRes = await call("/rest/update/provider/download/redis.extension/3.0.0.46", { method: "HEAD" });
		expect(headRes.status).toBe(302);

		const optRes = await call("/rest/update/provider/download/redis.extension/3.0.0.46", { method: "OPTIONS" });
		expect(optRes.status).toBe(204);
		expect(optRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

		const latestRes = await call("/rest/update/provider/download/bcprov/LATEST/");
		expect(latestRes.status).toBe(302);
		expect(latestRes.headers.get("cache-control")).toBe("public, max-age=300");
		expect(latestRes.headers.get("location")).toContain("bcprov-jdk18on-1.87.jar");

		// Central-all redirect
		const centralRes = await call("/rest/update/provider/download/com.mysql.cj/8.0.9/");
		expect(centralRes.status).toBe(302);
		expect(centralRes.headers.get("location")).toBe(
			"https://repo1.maven.org/maven2/mysql/mysql-connector-java/8.0.9-rc/mysql-connector-java-8.0.9-rc.jar"
		);
		expect(calls).toEqual([]);
	});

	it("streams jar when allowRedirect=false", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		const jarUrl = "https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar";
		mockFetch({ [jarUrl]: "FAKE_JAR_BYTES" });

		const res = await call("/rest/update/provider/download/redis.extension/3.0.0.46?allowRedirect=false");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("FAKE_JAR_BYTES");
		expect(res.headers.get("content-type")).toBe("application/x-zip-compressed");
		expect(res.headers.get("content-disposition")).toBe('attachment; filename="redis.extension-3.0.0.46.jar"');
	});

	it("answers known 404s natively without calling legacy fallback", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		mockFetch({});

		const res = await call("/rest/update/provider/download/redis.extension/3.0.0.51-mc2/");
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("No jar available for bundle redis.extension in Version 3.0.0.51-mc2");
		expect(res.headers.get("cache-control")).toBe("public, max-age=300");
		expect(calls).toEqual([]);
	});

	it("proxies pending-upload and unknown bundles to LEGACY_FALLBACK_ORIGIN when enabled, logging without query strings", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		const pendingPath = "/rest/update/provider/download/argon2.extension/1.0.0.5/";
		const unknownPath = "/rest/update/provider/download/unknown.bundle/1.2.3/";
		const secretQuery = "?serverSecurityKey=TOP_SECRET_KEY&webSecurityKey=ANOTHER_SECRET";

		mockFetch({
			[LEGACY_ORIGIN + pendingPath + secretQuery]: new Response("JAR_STREAM", {
				status: 200,
				headers: { "content-type": "application/java-archive" },
			}),
			[LEGACY_ORIGIN + unknownPath]: new Response("No jar available", { status: 404 }),
		});

		const pRes = await call(pendingPath + secretQuery);
		expect(pRes.status).toBe(200);
		expect(await pRes.text()).toBe("JAR_STREAM");
		expect(pRes.headers.get("x-lucee-worker-fallback")).toBe("bundle_pending_upload");
		expect(requests[0].headers.get("x-forwarded-host")).toBe("update.lucee.org");

		const uRes = await call(unknownPath);
		expect(uRes.status).toBe(404);
		expect(uRes.headers.get("x-lucee-worker-fallback")).toBe("bundle_unknown");

		// Verify structured logs and confirm secrets were NEVER logged
		expect(logSpy).toHaveBeenCalledTimes(2);
		const log1 = JSON.parse(String(logSpy.mock.calls[0][0]));
		const log2 = JSON.parse(String(logSpy.mock.calls[1][0]));
		expect(log1).toEqual({
			event: "legacy_fallback",
			hostname: "update.lucee.org",
			method: "GET",
			path: pendingPath,
			reason: "bundle_pending_upload",
			route: "update/provider/download/{bundle}/{version}",
			bundle: "argon2.extension",
			version: "1.0.0.5",
			upstreamStatus: 200,
		});
		expect(JSON.stringify(log1)).not.toContain("TOP_SECRET_KEY");
		expect(JSON.stringify(log1)).not.toContain("ANOTHER_SECRET");
		expect(log2.reason).toBe("bundle_unknown");
		expect(log2.upstreamStatus).toBe(404);
	});

	it("returns 404 directly for pending-upload and unknown bundles when LEGACY_FALLBACK_ENABLED=false", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		mockFetch({});

		const pRes = await call(
			"/rest/update/provider/download/argon2.extension/1.0.0.5/",
			{},
			{ LEGACY_FALLBACK_ENABLED: "false" }
		);
		expect(pRes.status).toBe(404);
		expect(await pRes.text()).toBe("No jar available for bundle argon2.extension in Version 1.0.0.5");

		const uRes = await call(
			"/rest/update/provider/download/unknown.bundle/1.2.3/",
			{},
			{ LEGACY_FALLBACK_ENABLED: "false" }
		);
		expect(uRes.status).toBe(404);
		expect(calls).toEqual([]);
	});

	it("blocks proxy loops if LEGACY_FALLBACK_ORIGIN matches a served host", async () => {
		await putBundleIndex(SAMPLE_INDEX);
		vi.spyOn(console, "error").mockImplementation(() => {});
		mockFetch({});

		const res = await call(
			"/rest/update/provider/download/unknown.bundle/1.2.3/",
			{},
			{ LEGACY_FALLBACK_ORIGIN: "https://update.lucee.org" }
		);
		expect(res.status).toBe(502);
		expect(calls).toEqual([]);
	});

	it("delegates download/lucee.core/{version} to core .lco download", async () => {
		await bindings().ARTIFACTS.put("org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.lco", "lco");
		mockFetch({});

		const res = await call("/rest/update/provider/download/lucee.core/6.2.1.122/");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(MAVEN_BRIDGE + "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.lco");
	});
});

describe("core downloads and ForgeBox redirects", () => {
	it.each([
		["download", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.lco"],
		["core", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.lco"],
		["loader", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.jar"],
		["loader-all", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.jar"],
		["light", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122-light.jar"],
		["zero", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122-zero.jar"],
		["war", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.war"],
		["express", "6.2.1.122", "org/lucee/lucee/6.2.1.122/lucee-6.2.1.122-express.zip"],
	])("redirects /rest/update/provider/%s/%s when present in R2", async (route, version, key) => {
		await bindings().ARTIFACTS.put(key, "artifact");
		mockFetch({});

		const res = await call("/rest/update/provider/" + route + "/" + version);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(MAVEN_BRIDGE + key);
		expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
		expect(calls).toEqual([]);
	});

	it("checks Maven bridge via HEAD when core file is not in R2", async () => {
		const url = MAVEN_BRIDGE + "org/lucee/lucee/7.1.0.10/lucee-7.1.0.10.jar";
		mockFetch({ [url]: "jar" });

		const res = await call("/rest/update/provider/loader/7.1.0.10");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(url);
		expect(calls).toEqual(["HEAD " + url]);
	});

	it("handles forgebox/{version} with light flag and invalid version 404", async () => {
		mockFetch({});
		const res = await call("/rest/update/provider/forgebox/5.3.4.54-rc");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			"https://downloads.ortussolutions.com/lucee/lucee/5.3.4.54-RC/cf-engine-5.3.4.54-RC.zip"
		);

		const lightRes = await call("/rest/update/provider/forgebox/6.2.1.122?light=true");
		expect(lightRes.status).toBe(302);
		expect(lightRes.headers.get("location")).toBe(
			"https://downloads.ortussolutions.com/lucee/lucee/6.2.1.122/cf-engine-6.2.1.122-light.zip"
		);

		const bad = await call("/rest/update/provider/forgebox/not-a-version");
		expect(bad.status).toBe(404);
		expect(await bad.text()).toBe("version [not-a-version] is not a Lucee version");
		expect((await call("/rest/update/provider/forgebox/6a2b1c122")).status).toBe(404);
	});
});

describe("pre-generated R2 JSON, dynamic routes, extension provider, droppable & echo routes", () => {
	it("serves pre-generated list / changelogLastUpdated / getdate from R2 when present", async () => {
		await bindings().ARTIFACTS.put("update/list.json", JSON.stringify([{ version: "6.2.1.122" }]));
		await bindings().ARTIFACTS.put("update/changelog-last-updated.json", JSON.stringify("2026-12-21T10:00:00Z"));
		await bindings().ARTIFACTS.put("update/release-dates.json", JSON.stringify({ "6.2.1.122": "2026-05-01T00:00:00Z" }));
		mockFetch({});

		const listRes = await call("/rest/update/provider/list");
		expect(listRes.status).toBe(200);
		expect(await listRes.json()).toEqual([{ version: "6.2.1.122" }]);

		const clRes = await call("/rest/update/provider/changelogLastUpdated");
		expect(clRes.status).toBe(200);
		expect(await clRes.json()).toBe("2026-12-21T10:00:00Z");

		const dtRes = await call("/rest/update/provider/getdate/6.2.1.122");
		expect(dtRes.status).toBe(200);
		expect(await dtRes.json()).toBe("2026-05-01T00:00:00Z");

		const dtMiss = await call("/rest/update/provider/getdate/9.9.9.9");
		expect(dtMiss.status).toBe(404);
		expect(calls).toEqual([]);
	});

	it("proxies dynamic update and extension routes when LEGACY_FALLBACK_ENABLED=true and returns 503 when false", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const infoPath = "/rest/update/provider/info/6.2.1.122";
		const extPath = "/rest/extension/provider/full/FAD1E8CB-4F45-4184-86359145767C29DE?version=1.0.0.1";

		mockFetch({
			[LEGACY_ORIGIN + infoPath]: new Response(JSON.stringify({ available: "6.2.2.0" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
			[LEGACY_ORIGIN + extPath]: new Response(null, {
				status: 302,
				headers: { location: "https://maven.lucee-services.com/org/lucee/ext/1.0.0.1/ext-1.0.0.1.lex" },
			}),
		});

		const infoRes = await call(infoPath);
		expect(infoRes.status).toBe(200);
		expect(await infoRes.json()).toEqual({ available: "6.2.2.0" });

		const extRes = await call(extPath, {}, {}, "https://extension.lucee.org");
		expect(extRes.status).toBe(302);
		expect(extRes.headers.get("location")).toContain(".lex");
		expect(logSpy).toHaveBeenCalledTimes(2);

		// When disabled, returns 503
		const disabledInfo = await call(infoPath, {}, { LEGACY_FALLBACK_ENABLED: "false" });
		expect(disabledInfo.status).toBe(503);
		const disabledExt = await call(extPath, {}, { LEGACY_FALLBACK_ENABLED: "false" }, "https://extension.lucee.org");
		expect(disabledExt.status).toBe(503);
	});

	it("handles droppable & no-op routes natively", async () => {
		mockFetch({});
		expect((await call("/rest/update/provider/expressTemplates")).status).toBe(501);
		expect(await (await call("/rest/update/provider/list-missing")).json()).toEqual({});
		expect((await call("/rest/update/provider/buildLatest")).status).toBe(200);
		expect((await call("/rest/update/provider/reset")).status).toBe(200);
		expect((await call("/rest/update/provider/cleanupForgeboxSnapshots")).status).toBe(200);
		expect((await call("/rest/update/provider/cleanupForgeboxSnapshots", { method: "POST" })).status).toBe(200);
		expect((await call("/rest/update/provider/get/6.2.1.122")).status).toBe(501);
		expect((await call("/rest/extension/provider/updateCache")).status).toBe(200);
		expect((await call("/rest/extension/provider/reset")).status).toBe(200);
		expect((await call("/rest/extension/provider/full/some-id", { method: "OPTIONS" })).status).toBe(204);
		expect(calls).toEqual([]);
	});

	it("handles echoGet, echoPost, echoPut, echoDelete natively", async () => {
		mockFetch({});
		const g = await call("/rest/update/provider/echoGet?statusCode=201&mimeType=text/plain&charset=utf-8&foo=bar");
		expect(g.status).toBe(201);
		expect(g.headers.get("content-type")).toBe("text/plain;charset=utf-8");
		const gBody = (await g.json()) as { url: Record<string, string>; cgi: Record<string, string> };
		expect(gBody.url.foo).toBe("bar");
		expect(gBody.cgi.request_method).toBe("GET");

		const p = await call("/rest/update/provider/echoPost", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "a=1&b=2",
		});
		expect(p.status).toBe(200);
		const pBody = (await p.json()) as { form: Record<string, string> };
		expect(pBody.form).toEqual({ a: "1", b: "2" });

		expect((await call("/rest/update/provider/echoPut", { method: "PUT", body: "hi" })).status).toBe(200);
		expect((await call("/rest/update/provider/echoDelete", { method: "DELETE" })).status).toBe(200);
	});
});

describe("test hostname update-test.lucee.org", () => {
	const TEST_HOST = "https://update-test.lucee.org";

	async function snapshot(res: Response) {
		return { status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() };
	}

	it.each([
		"/",
		"/robots.txt",
		"/healthcheck/",
		"/rest/update/provider/download/redis.extension/3.0.0.46/",
		"/rest/update/provider/download/redis.extension/3.0.0.46/?allowRedirect=false",
		"/rest/update/provider/download/argon2.extension/1.0.0.5/",
		"/rest/update/provider/download/no.such.bundle/1.0.0.0/",
		"/rest/update/provider/core/6.2.1.122/",
		"/rest/update/provider/forgebox/6.2.1.122",
		"/rest/update/provider/list-missing",
		"/rest/update/provider/info/6.2.1.122",
	])("answers %s exactly like update.lucee.org", async (path) => {
		await putBundleIndex(SAMPLE_INDEX);
		await bindings().ARTIFACTS.put("org/lucee/lucee/6.2.1.122/lucee-6.2.1.122.lco", "lco");
		mockFetch({
			[LEGACY_ORIGIN + "/rest/update/provider/info/6.2.1.122"]: new Response("legacy", { status: 200 }),
			"https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar": "JAR",
		});
		const prod = await snapshot(await call(path));
		const test = await snapshot(await call(path, {}, {}, TEST_HOST));
		expect(test).toEqual(prod);
	});

	it("forwards x-forwarded-host update-test.lucee.org to the legacy fallback", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		mockFetch({ [LEGACY_ORIGIN + "/rest/update/provider/info/6.2.1.122"]: new Response("{}", { status: 200 }) });
		const res = await call("/rest/update/provider/info/6.2.1.122", {}, {}, TEST_HOST);
		expect(res.status).toBe(200);
		expect(requests[0].headers.get("x-forwarded-host")).toBe("update-test.lucee.org");
	});
});
