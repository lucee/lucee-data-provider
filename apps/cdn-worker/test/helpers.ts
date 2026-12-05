import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Env } from "../src/env";
import { resetExistenceCache } from "../src/existence";
import worker from "../src/index";

export const HOST = "https://cdn-r2.lucee.org";
export const ORIGIN = "https://origin.example.org/";
export const S3 = "https://lucee-downloads.s3.eu-west-1.amazonaws.com/";
export const GITHUB = "https://github.com/lucee/Lucee/releases/download/";
export const CENTRAL = "https://repo1.maven.org/maven2/";
// made-up credentials of the tests; not real
export const SECRETS = { S3_UPSTREAM_ACCESS_KEY_ID: "AKIATESTTESTTESTTEST", S3_UPSTREAM_SECRET_ACCESS_KEY: "test-secret-access-key-not-real" } as const;

export type Route = (req: Request) => Response | Promise<Response> | undefined;

/** fetch calls seen by the mock, as "METHOD url" */
export let calls: string[] = [];
/** the requests seen by the mock */
export let requests: Request[] = [];

/** replaces the global fetch; unmatched requests answer 404, so a test never reaches the network */
export function mockFetch(routes: Record<string, Route | Response | string>) {
	calls = [];
	requests = [];
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input as RequestInfo, init);
		calls.push(`${req.method} ${req.url}`);
		requests.push(req);
		const route = routes[req.url];
		if (route !== undefined) {
			if (typeof route === "string") {
				const headers = { "content-length": String(new TextEncoder().encode(route).byteLength), "content-type": "application/zip" };
				return new Response(req.method === "HEAD" ? null : route, { status: 200, headers });
			}
			if (route instanceof Response) return route.clone();
			const res = await route(req);
			if (res) return res;
		}
		return new Response("missing", { status: 404 });
	});
}

export function bindings(): Env {
	return env as unknown as Env;
}

export async function call(path: string, init: RequestInit = {}, overrides: Partial<Record<keyof Env, string>> = {}): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(HOST + path, init) as never, { ...bindings(), ...overrides } as Env, ctx);
	const body = res.body ? await res.arrayBuffer() : null;
	await waitOnExecutionContext(ctx);
	return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** empty bucket, empty caches */
export async function resetState(): Promise<void> {
	const objects = await bindings().ARTIFACTS.list();
	await Promise.all(objects.objects.map((o) => bindings().ARTIFACTS.delete(o.key)));
	resetExistenceCache();
}

/** no Cache API state carried between tests: every test uses its own paths, or these settings */
export const NO_CACHE = { NEGATIVE_CACHE_TTL_MINUTES: "0", PASSTHROUGH_CACHE_TTL_MINUTES: "0" } as const;
