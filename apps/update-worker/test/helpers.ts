import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { resetBundleIndexCache, type BundleIndexFile } from "../src/bundle-index";
import { resetCoreExistenceCache } from "../src/core-downloads";
import type { Env } from "../src/env";
import worker from "../src/index";

export const HOST = "https://update.lucee.org";
export const LEGACY_ORIGIN = "https://lucee-update-712327080957.europe-west1.run.app";
export const MAVEN_BRIDGE = "https://maven.lucee-services.com/";

export type Route = (req: Request) => Response | Promise<Response> | undefined;

export let calls: string[] = [];
export let requests: Request[] = [];

export function mockFetch(routes: Record<string, Route | Response | string>) {
	calls = [];
	requests = [];
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input as RequestInfo, init);
		calls.push(req.method + " " + req.url);
		requests.push(req);
		const route = routes[req.url];
		if (route !== undefined) {
			if (typeof route === "string") {
				const headers = {
					"content-length": String(new TextEncoder().encode(route).byteLength),
					"content-type": "application/java-archive",
				};
				return new Response(req.method === "HEAD" ? null : route, { status: 200, headers });
			}
			if (route instanceof Response) return route.clone();
			const res = await route(req);
			if (res) return res;
		}
		return new Response("upstream not found", { status: 404 });
	});
}

export function bindings(): Env {
	return env as unknown as Env;
}

export async function call(
	path: string,
	init: RequestInit = {},
	overrides: Partial<Record<keyof Env, string>> = {},
	host: string = HOST
): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(host + path, init) as never, { ...bindings(), ...overrides } as Env, ctx);
	const body = res.body ? await res.arrayBuffer() : null;
	await waitOnExecutionContext(ctx);
	return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

export async function putBundleIndex(index: BundleIndexFile, key = "bundles/index.json"): Promise<void> {
	await bindings().ARTIFACTS.put(key, JSON.stringify(index), {
		httpMetadata: { contentType: "application/json" },
	});
	resetBundleIndexCache();
}

export async function resetState(): Promise<void> {
	const objects = await bindings().ARTIFACTS.list();
	await Promise.all(objects.objects.map((o) => bindings().ARTIFACTS.delete(o.key)));
	resetBundleIndexCache();
	resetCoreExistenceCache();
}

export const SAMPLE_INDEX: BundleIndexFile = {
	format: "lucee-bundle-index",
	formatVersion: 1,
	generated: "2026-12-16 11:45 (Europe/Zurich)",
	aliases: {
		jtds: ["net.sourceforge.jtds"],
		"net.sourceforge.jtds": ["jtds"],
		"image.extension": ["org.lucee.image.extension"],
		"org.lucee.image.extension": ["image.extension"],
		"hibernate.extension": ["org.lucee.hibernate.extension"],
		"org.lucee.hibernate.extension": ["hibernate.extension"],
	},
	bundles: {
		"redis.extension": {
			"3.0.0.46": {
				status: "resolved",
				url: "https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar",
				source: "lucee-services",
				liveStatus: 302,
			},
		},
		"argon2.extension": {
			"1.0.0.5": {
				status: "pending-upload",
				url: null,
				source: "bundle-cache",
				liveStatus: 200,
				target: "https://maven.lucee-services.com/org/lucee/argon2.extension/1.0.0.5/argon2.extension-1.0.0.5.jar",
			},
		},
		"com.mysql.cj": {
			"8.0.9": {
				status: "resolved",
				url: "https://repo1.maven.org/maven2/mysql/mysql-connector-java/8.0.9-rc/mysql-connector-java-8.0.9-rc.jar",
				source: "maven-central-identical",
				liveStatus: 404,
			},
		},
		jtds: {
			"1.2.8": {
				status: "resolved",
				url: "https://maven.lucee-services.com/org/lucee/jtds/1.2.8/jtds-1.2.8.jar",
				source: "lucee-services",
				liveStatus: 302,
			},
		},
		"org.lucee.image.extension": {
			"2.0.0.33": {
				status: "resolved",
				url: "https://maven.lucee-services.com/org/lucee/org.lucee.image.extension/2.0.0.33/org.lucee.image.extension-2.0.0.33.jar",
				source: "lucee-services",
				liveStatus: 302,
			},
		},
		"hibernate.extension": {
			"3.5.5.89": {
				status: "resolved",
				url: "https://maven.lucee-services.com/org/lucee/hibernate.extension/3.5.5.89/hibernate.extension-3.5.5.89.jar",
			},
		},
		"org.lucee.hibernate.extension": {
			"5.6.15.24": {
				status: "resolved",
				url: "https://repo1.maven.org/maven2/org/lucee/hibernate-extension/5.6.15.24/hibernate-extension-5.6.15.24.jar",
			},
		},
		"lucee.image.extension": {
			"1.0.0.47-SNAPSHOT": {
				status: "resolved",
				url: "https://maven.lucee-services.com/org/lucee/lucee.image.extension/1.0.0.47-SNAPSHOT/lucee.image.extension-1.0.0.47-SNAPSHOT.jar",
				source: "lucee-services",
				liveStatus: 302,
			},
		},
		bcprov: {
			latest: {
				status: "resolved",
				url: "https://repo1.maven.org/maven2/org/bouncycastle/bcprov-jdk18on/1.87/bcprov-jdk18on-1.87.jar",
				source: "maven-central",
				liveStatus: 302,
				latest: true,
			},
		},
	},
	notFound: {
		"redis.extension": {
			"3.0.0.51-mc2": {
				liveStatus: 404,
				reason: "observed miss in bundleLookup log",
			},
		},
		"net.sourceforge.jtds": {
			"1.3.1": {
				liveStatus: 404,
				reason: "known miss",
			},
		},
	},
};
