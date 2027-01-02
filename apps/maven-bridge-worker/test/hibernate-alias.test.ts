import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CDN, call, calls, mockFetch, resetState } from "./helpers";

beforeEach(async () => {
	await resetState();
});
afterEach(() => {
	vi.restoreAllMocks();
});

const central = "https://repo1.maven.org/maven2/org/lucee/hibernate-extension/5.6.15.24/hibernate-extension-5.6.15.24.jar";
const legacy = "/hibernate/extension/5.6.15.24/extension-5.6.15.24.jar";

describe("legacy hibernate.extension bundle path", () => {
	it("answers the HEAD and GET requests of Lucee core with the renamed Hibernate jar", async () => {
		mockFetch({ [central]: "hibernate jar" });
		const head = await call(legacy, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe("13");
		expect(await head.text()).toBe("");

		const get = await call(legacy);
		expect(get.status).toBe(200);
		expect(await get.text()).toBe("hibernate jar");
		expect(calls).toEqual(["HEAD " + central, "GET " + central]);
	});

	it("answers 404 when the version does not exist", async () => {
		mockFetch({});
		const res = await call("/hibernate/extension/5.6.15.99/extension-5.6.15.99.jar", { method: "HEAD" });
		expect(res.status).toBe(404);
	});

	it("serves snapshots from the Lucee Maven repository", async () => {
		const path = "org/lucee/org.lucee.hibernate.extension/5.6.15.19-SNAPSHOT/org.lucee.hibernate.extension-5.6.15.19-SNAPSHOT.jar";
		mockFetch({
			[CDN + path]: "snapshot jar",
			["https://cdn.lucee.org/" + path]: "snapshot jar"
		});
		const res = await call("/hibernate/extension/5.6.15.19-SNAPSHOT/extension-5.6.15.19-SNAPSHOT.jar");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("snapshot jar");
	});

	it("does not remap older versions or mismatched file names", async () => {
		mockFetch({ [central]: "hibernate jar" });
		for (const path of [
			"/hibernate/extension/3.5.5.89/extension-3.5.5.89.jar",
			"/hibernate/extension/5.4.29.37/extension-5.4.29.37.jar",
			"/hibernate/extension/5.6.15.24/extension-5.6.15.23.jar"
		]) {
			expect((await call(path, { method: "HEAD" })).status).toBe(404);
		}
		expect(calls).toEqual([]);
	});
});
