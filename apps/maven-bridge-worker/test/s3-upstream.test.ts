import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { S3Upstream, amzDateOf, s3HostOf, s3KeyOfUrl, s3PathOfKey, signV4, sizeOfContentRange, toPublicOriginUrl } from "../src/s3-upstream";
import { CDN, PUBLIC_CDN, GITHUB, GROUP_METADATA, REDIS_METADATA, call, calls, forgeboxRoute, mockFetch, resetState } from "./helpers";

const bindings = env as unknown as Env;
const S3_HOST = "https://lucee-downloads.s3.eu-west-1.amazonaws.com/";
// made-up credentials of the tests; not real
const SECRETS = { S3_UPSTREAM_ACCESS_KEY_ID: "AKIATESTTESTTESTTEST", S3_UPSTREAM_SECRET_ACCESS_KEY: "test-secret-access-key-not-real" } as const;
const FILL = { R2_MODE: "serve", R2_FILL_ON_MISS: "true" } as const;
const FILL_S3 = { ...FILL, ...SECRETS } as const;

const baseRoutes = () => ({
	"https://www.forgebox.io/rest/extension/provider/info?type=all&withLogo=false": forgeboxRoute(),
	"https://extension.lucee.org/rest/extension/provider/info?type=all&withLogo=false": Response.json({ extensions: [] }),
	[`${CDN}org/lucee/maven-metadata.xml`]: GROUP_METADATA,
	[`${CDN}org/lucee/redis-extension/maven-metadata.xml`]: REDIS_METADATA
});

/** what S3 sends with an object: lots of x-amz-* headers and a server header that must never reach a client */
function s3Object(body: string, extra: Record<string, string> = {}): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"content-length": String(new TextEncoder().encode(body).byteLength),
			etag: '"0123456789abcdef0123456789abcdef"',
			"last-modified": "Tue, 27 Oct 2026 16:21:27 GMT",
			"x-amz-request-id": "REQ123",
			"x-amz-id-2": "HOST123",
			"x-amz-meta-secret-looking": "nope",
			"x-amz-version-id": "v1",
			server: "AmazonS3",
			...extra
		}
	});
}

function isProbe(req: Request): boolean {
	return req.method === "GET" && req.headers.get("range") === "bytes=0-0";
}

/** S3: a 206 of the first byte for a metadata probe, the full object for a GET */
function s3Route(body: string, extra: Record<string, string> = {}): (req: Request) => Response {
	return (req) => {
		if (isProbe(req)) {
			const len = new TextEncoder().encode(body).byteLength;
			if (len === 0) {
				return new Response(null, { status: 416, headers: { "content-range": "bytes */0", "accept-ranges": "bytes", ...extra } });
			}
			return new Response(body.slice(0, 1), {
				status: 206,
				headers: {
					"content-range": `bytes 0-0/${len}`,
					"content-length": "1",
					etag: '"0123456789abcdef0123456789abcdef"',
					"last-modified": "Tue, 27 Oct 2026 16:21:27 GMT",
					"accept-ranges": "bytes",
					"x-amz-request-id": "REQ123",
					server: "AmazonS3",
					...extra
				}
			});
		}
		return s3Object(body, extra);
	};
}

const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** the signature a request with `method` has to carry, recomputed from the request the worker sent */
async function expectedSignature(req: Request, method: string, key: string, accessKeyId = SECRETS.S3_UPSTREAM_ACCESS_KEY_ID, secretAccessKey = SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY, region = "eu-west-1"): Promise<string> {
	const url = new URL(req.url);
	const amzDate = req.headers.get("x-amz-date")!;
	const headers: Record<string, string> = {
		host: url.host,
		"x-amz-content-sha256": emptyHash,
		"x-amz-date": amzDate
	};
	for (const name of ["range", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "accept-encoding", "content-type", "content-md5"]) {
		const value = req.headers.get(name);
		if (value !== null) headers[name] = value;
	}
	const signed = await signV4({
		accessKeyId,
		secretAccessKey,
		region,
		service: "s3",
		method,
		path: s3PathOfKey(key),
		headers,
		payloadHash: emptyHash,
		amzDate
	});
	return signed.signature;
}

function signatureOf(req: Request): string {
	return /Signature=([0-9a-f]{64})$/.exec(req.headers.get("authorization")!)![1];
}

beforeEach(async () => {
	await resetState();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("AWS Signature Version 4", () => {
	const accessKeyId = "AKIAIOSFODNN7EXAMPLE";
	const secretAccessKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
	const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

	// the S3 examples of "Authenticating Requests: Using the Authorization Header (AWS Signature Version 4)"
	it("signs the GET Object example (with a Range header) like AWS", async () => {
		const signed = await signV4({
			accessKeyId,
			secretAccessKey,
			region: "us-east-1",
			service: "s3",
			method: "GET",
			path: "/test.txt",
			headers: {
				Host: "examplebucket.s3.amazonaws.com",
				Range: "bytes=0-9",
				"x-amz-content-sha256": emptyHash,
				"x-amz-date": "20130524T000000Z"
			},
			payloadHash: emptyHash,
			amzDate: "20130524T000000Z"
		});
		expect(signed.signedHeaders).toBe("host;range;x-amz-content-sha256;x-amz-date");
		expect(signed.signature).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
		expect(signed.authorization).toBe(
			"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
				"SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
				"Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
		);
	});

	it("signs the GET Bucket Lifecycle example (query string) like AWS", async () => {
		const signed = await signV4({
			accessKeyId,
			secretAccessKey,
			region: "us-east-1",
			service: "s3",
			method: "GET",
			path: "/",
			query: "lifecycle=",
			headers: { host: "examplebucket.s3.amazonaws.com", "x-amz-content-sha256": emptyHash, "x-amz-date": "20130524T000000Z" },
			payloadHash: emptyHash,
			amzDate: "20130524T000000Z"
		});
		expect(signed.signature).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
	});

	it("signs the GET Bucket (List Objects) example like AWS", async () => {
		const signed = await signV4({
			accessKeyId,
			secretAccessKey,
			region: "us-east-1",
			service: "s3",
			method: "GET",
			path: "/",
			query: "max-keys=2&prefix=J",
			headers: { host: "examplebucket.s3.amazonaws.com", "x-amz-content-sha256": emptyHash, "x-amz-date": "20130524T000000Z" },
			payloadHash: emptyHash,
			amzDate: "20130524T000000Z"
		});
		expect(signed.signature).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
	});

	it("reuses the derived key within a day and derives a new one for another day", async () => {
		const sign = (amzDate: string) =>
			signV4({
				accessKeyId,
				secretAccessKey,
				region: "us-east-1",
				service: "s3",
				method: "GET",
				path: "/a",
				headers: { host: "h", "x-amz-date": amzDate },
				payloadHash: emptyHash,
				amzDate
			});
		const a = await sign("20130524T000000Z");
		const again = await sign("20130524T000000Z");
		const next = await sign("20130525T000000Z");
		expect(again.signature).toBe(a.signature);
		expect(next.signature).not.toBe(a.signature);
	});

	it("formats the x-amz-date", () => {
		expect(amzDateOf(new Date("2013-05-24T00:00:00.123Z"))).toBe("20130524T000000Z");
	});
});

describe("S3 key mapping", () => {
	it("maps a CDN URL to the key of the same path: Maven layout and flat legacy names", () => {
		expect(s3KeyOfUrl(CDN, `${CDN}org/lucee/lucee/7.1.0.10/lucee-7.1.0.10.jar`)).toBe("org/lucee/lucee/7.1.0.10/lucee-7.1.0.10.jar");
		expect(s3KeyOfUrl(CDN, `${CDN}lucee-light-6.2.0.321.jar`)).toBe("lucee-light-6.2.0.321.jar");
		expect(s3KeyOfUrl(CDN, `${CDN}6.2.0.321.lco`)).toBe("6.2.0.321.lco");
	});

	it("keeps SNAPSHOT keys plain: the snapshots/ prefix only exists in R2", () => {
		const snap = "org/lucee/lucee/8.0.1.12-SNAPSHOT/lucee-8.0.1.12-SNAPSHOT.pom";
		expect(s3KeyOfUrl(CDN, CDN + snap)).toBe(snap);
	});

	it("decodes the URL path and ignores the query", () => {
		expect(s3KeyOfUrl(CDN, `${CDN}org/lucee/x/1.0+1/x-1.0%2B1.jar?a=b#c`)).toBe("org/lucee/x/1.0+1/x-1.0+1.jar");
	});

	it("does not map other origins, directories, the origin itself or broken escapes", () => {
		expect(s3KeyOfUrl(CDN, `${GITHUB}7.1.0.10/lucee-7.1.0.10.jar`)).toBeUndefined();
		expect(s3KeyOfUrl(CDN, "https://cdn.lucee.org.evil.example/org/lucee/a.jar")).toBeUndefined();
		expect(s3KeyOfUrl(CDN, `${CDN}org/lucee/lucee/`)).toBeUndefined();
		expect(s3KeyOfUrl(CDN, CDN)).toBeUndefined();
		expect(s3KeyOfUrl(CDN, `${CDN}org/%zz.jar`)).toBeUndefined();
		expect(s3KeyOfUrl(CDN, "not a url")).toBeUndefined();
	});

	it("encodes the canonical S3 path per segment", () => {
		expect(s3PathOfKey("org/lucee/a b/x+1(2)!*'.jar")).toBe("/org/lucee/a%20b/x%2B1%282%29%21%2A%27.jar");
		expect(s3PathOfKey("6.2.0.321.lco")).toBe("/6.2.0.321.lco");
	});

	it("builds the virtual-hosted host of the bucket and refuses names it cannot use that way", () => {
		expect(s3HostOf("lucee-downloads", "eu-west-1")).toBe("lucee-downloads.s3.eu-west-1.amazonaws.com");
		expect(s3HostOf("lucee-downloads", "us-east-1")).toBe("lucee-downloads.s3.us-east-1.amazonaws.com");
		expect(s3HostOf("my.bucket", "us-east-1")).toBeUndefined();
		expect(s3HostOf("lucee-downloads", "us-east-1/../x")).toBeUndefined();
	});
});

describe("S3 region", () => {
	it("defaults to eu-west-1, the region of lucee-downloads, and builds the host from the configured region", async () => {
		const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";
		mockFetch(baseRoutes());
		// no S3_UPSTREAM_REGION override: the default region is used (wrangler.toml vars are not part of the test bindings)
		const res = await call("/" + lex, {}, { ...FILL_S3, S3_UPSTREAM_REGION: "" });
		expect(res.status).toBe(404);
		expect(calls.some((c) => c.includes("lucee-downloads.s3.eu-west-1.amazonaws.com"))).toBe(true);
		expect(calls.some((c) => c.includes("s3.us-east-1.amazonaws.com"))).toBe(false);
	});

	it("uses another region when it is configured", async () => {
		const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";
		mockFetch({ ...baseRoutes(), ["https://lucee-downloads.s3.us-east-1.amazonaws.com/" + lex]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object("lexbody")) });
		const res = await call("/" + lex, {}, { ...FILL_S3, S3_UPSTREAM_REGION: "us-east-1" });
		expect(res.status).toBe(200);
		expect(calls).toContain("GET https://lucee-downloads.s3.us-east-1.amazonaws.com/" + lex);
	});
});

describe("R2 miss read from S3", () => {
	const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";

	it("fetches a miss with signed requests from the bucket, not from the CDN, and stores it in R2", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const requests: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => {
				requests.push(req);
				return s3Route("lexbody")(req);
			}
		});
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("lexbody");
		expect(calls.filter((c) => c === `GET ${S3_HOST}${lex}`).length).toBeGreaterThanOrEqual(1);
		expect(calls.some((c) => c.startsWith(`HEAD ${S3_HOST}`))).toBe(false);
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org/org/lucee/redis-extension/2.0.0.1/"))).toBe(false);

		const probe = requests.find(isProbe);
		const get = requests.find((r) => r.method === "GET" && r.headers.get("range") !== "bytes=0-0");
		expect(probe).toBeDefined();
		expect(get).toBeDefined();
		for (const req of [probe!, get!]) {
			expect(req.headers.get("x-amz-date")).toMatch(/^\d{8}T\d{6}Z$/);
			expect(req.headers.get("x-amz-content-sha256")).toBe(emptyHash);
			expect(req.headers.get("accept-encoding")).toBe("identity");
			expect(signatureOf(req)).toBe(await expectedSignature(req, "GET", lex));
		}
		expect(probe!.headers.get("authorization")).toContain("SignedHeaders=accept-encoding;host;range;x-amz-content-sha256;x-amz-date,");
		expect(get!.headers.get("authorization")).toContain("SignedHeaders=accept-encoding;host;x-amz-content-sha256;x-amz-date,");

		const stored = await bindings.ARTIFACTS!.get(lex);
		expect(await stored!.text()).toBe("lexbody");
		expect(log.mock.calls.map((c) => String(c[0]))).toContain(`maven-bridge upstream=s3 GET [${lex}] HTTP 200`);
	});

	it("does not pass S3 headers on to the client", async () => {
		mockFetch({ ...baseRoutes(), [S3_HOST + lex]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object("lexbody")) });
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(200);
		const names = [...res.headers.keys()];
		expect(names.filter((n) => n.startsWith("x-amz"))).toEqual([]);
		expect(names).not.toContain("server");
		expect(res.headers.get("etag")).toBe('"0123456789abcdef0123456789abcdef"');
		// the stored object does not carry them either
		const stored = await bindings.ARTIFACTS!.head(lex);
		expect(JSON.stringify(stored!.customMetadata)).not.toContain("amz");
	});

	it("stores SNAPSHOT misses below snapshots/ in R2 while reading the plain key from S3", async () => {
		const snap = "org/lucee/redis-extension/3.0.0.1-SNAPSHOT/redis-extension-3.0.0.1-SNAPSHOT.lex";
		mockFetch({ ...baseRoutes(), [S3_HOST + snap]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object("snapshot-1")) });
		const res = await call("/" + snap, {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("snapshot-1");
		expect(calls).toContain(`GET ${S3_HOST}${snap}`);
		expect(calls.some((c) => c.includes("/snapshots/"))).toBe(false);
		expect(await bindings.ARTIFACTS!.head("snapshots/" + snap)).not.toBeNull();
		expect(await bindings.ARTIFACTS!.head(snap)).toBeNull();
	});

	it("reads the flat legacy name at the bucket root for older core builds", async () => {
		const flat = "lucee-light-6.2.0.321.jar";
		mockFetch({ ...baseRoutes(), [S3_HOST + flat]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object("jar")) });
		const res = await call("/org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar", {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("jar");
		// the Maven layout key is checked first, then the flat name
		const maven = calls.indexOf(`GET ${S3_HOST}org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar`);
		const legacy = calls.indexOf(`GET ${S3_HOST}${flat}`);
		expect(maven).toBeGreaterThanOrEqual(0);
		expect(legacy).toBeGreaterThan(maven);
		// R2 gets the Maven-layout key
		expect(await bindings.ARTIFACTS!.head("org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar")).not.toBeNull();
	});

	it("stores a file larger than the stream limit first, then serves it", async () => {
		const body = "x".repeat(2048);
		mockFetch({ ...baseRoutes(), [S3_HOST + lex]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object(body)) });
		const res = await call("/" + lex, {}, { ...FILL_S3, R2_FILL_STREAM_MAX_MB: "0" });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(body);
		expect((await bindings.ARTIFACTS!.head(lex))!.size).toBe(body.length);
	});

	it("answers 404 when S3 has no such key, without S3's error XML, and does not ask the CDN", async () => {
		const xml = '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><RequestId>REQ</RequestId></Error>';
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: () => new Response(xml, { status: 404, headers: { "content-type": "application/xml", "x-amz-request-id": "REQ" } })
		});
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(404);
		const text = await res.text();
		expect(text).not.toContain("NoSuchKey");
		expect(text).not.toContain("<Error>");
		expect([...res.headers.keys()].filter((n) => n.startsWith("x-amz"))).toEqual([]);
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org/org/lucee/redis-extension/2.0.0.1/"))).toBe(false);
		expect(await bindings.ARTIFACTS!.head(lex)).toBeNull();
	});

	it("remembers a 404 of S3 for the negative cache TTL", async () => {
		mockFetch({ ...baseRoutes(), [S3_HOST + lex]: () => new Response("<Error/>", { status: 404 }) });
		expect((await call("/" + lex, {}, FILL_S3)).status).toBe(404);
		const before = calls.filter((c) => c.includes(S3_HOST + lex)).length;
		expect((await call("/" + lex, {}, FILL_S3)).status).toBe(404);
		expect(calls.filter((c) => c.includes(S3_HOST + lex)).length).toBe(before);
	});

	it("serves a stored file from R2 without any request to S3", async () => {
		await bindings.ARTIFACTS!.put(lex, "stored");
		mockFetch(baseRoutes());
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("stored");
		expect(calls.some((c) => c.includes("amazonaws.com") || c.includes(lex))).toBe(false);
	});

	it("hashes a file that has no checksum file from S3 (computed checksum, one download into R2)", async () => {
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => (req.method === "HEAD" ? new Response(null, { status: 200 }) : s3Object("abc"))
		});
		const res = await call(`/${lex}.sha1`, {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
		// one full download; a metadata probe may precede it
		const fileGets = calls.filter((c) => c === `GET ${S3_HOST}${lex}`);
		expect(fileGets.length).toBeGreaterThanOrEqual(1);
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org/org/lucee/redis-extension/2.0.0.1/"))).toBe(false);
	});

	it("leaves URLs outside the CDN origin alone: GitHub Release assets are fetched unsigned", async () => {
		const gh = `${GITHUB}7.1.0.10/lucee-7.1.0.10.jar`;
		const seen: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[gh]: (req) => {
				seen.push(req);
				return new Response(req.method === "HEAD" ? null : "jar", { status: 200, headers: { "content-length": "3" } });
			}
		});
		const res = await call("/org/lucee/lucee/7.1.0.10/lucee-7.1.0.10.jar", {}, FILL_S3);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("jar");
		expect(seen.length).toBeGreaterThan(0);
		for (const req of seen) expect(req.headers.has("authorization")).toBe(false);
		expect(calls.some((c) => c.includes("amazonaws.com"))).toBe(false);
	});
});

describe("without S3 secrets", () => {
	const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";

	it("fetches the miss from the CDN as before and says so in the log", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		mockFetch({ ...baseRoutes(), [CDN + lex]: "lexbody" });
		const res = await call("/" + lex, {}, FILL);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("lexbody");
		expect(calls).toContain(`GET ${CDN}${lex}`);
		expect(calls.some((c) => c.includes("amazonaws.com"))).toBe(false);
		expect(log.mock.calls.map((c) => String(c[0]))).toContain(`maven-bridge upstream=cdn GET [${lex}] (S3 not configured)`);
		expect(await (await bindings.ARTIFACTS!.get(lex))!.text()).toBe("lexbody");
	});

	it("uses the CDN when only one of the two secrets is set", async () => {
		mockFetch({ ...baseRoutes(), [CDN + lex]: "lexbody" });
		const res = await call("/" + lex, {}, { ...FILL, S3_UPSTREAM_ACCESS_KEY_ID: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID });
		expect(res.status).toBe(200);
		expect(calls.some((c) => c.includes("amazonaws.com"))).toBe(false);
	});

	it("still answers a redirect to the CDN when R2 fill is off", async () => {
		mockFetch({ ...baseRoutes(), [CDN + lex]: "lexbody" });
		const res = await call("/" + lex, {}, { R2_MODE: "serve" });
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(PUBLIC_CDN + lex);
	});
});

describe("S3 failures fall back to the CDN", () => {
	const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";

	it.each([
		["503 (S3 outage)", () => new Response("slow down", { status: 503 })],
		["a redirect (wrong region)", () => new Response(null, { status: 301, headers: { location: "https://elsewhere.example/x" } })],
		["a network error", () => Promise.reject(new TypeError("Network connection lost"))]
	])("serves the miss from the CDN after %s, and logs it", async (_label, failing) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		mockFetch({ ...baseRoutes(), [S3_HOST + lex]: failing as never, [CDN + lex]: "lexbody" });
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toBe("lexbody");
		expect(calls).toContain(`GET ${CDN}${lex}`);
		expect(warn.mock.calls.some((c) => String(c[0]).includes(`upstream=s3`) && String(c[0]).includes(`[${lex}]`) && String(c[0]).includes("falling back to the CDN"))).toBe(true);
		expect(log.mock.calls.map((c) => String(c[0]))).toContain(`maven-bridge upstream=cdn GET [${lex}] (S3 fallback)`);
	});

	it("treats a 403 AccessDenied as missing, without asking the CDN", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: () => new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message><AWSAccessKeyId>AKIATEST</AWSAccessKeyId></Error>", { status: 403 }),
			[CDN + lex]: "lexbody"
		});
		const res = await call("/" + lex, {}, FILL_S3);
		expect(res.status).toBe(404);
		expect(await res.text()).not.toContain("AccessDenied");
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org/org/lucee/redis-extension/2.0.0.1/"))).toBe(false);
		const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes("treated as missing"))!;
		expect(line).toContain(`upstream=s3`);
		expect(line).toContain(`[${lex}] HTTP 403 [AccessDenied (Access Denied)], treated as missing`);
		expect(line).not.toContain("AKIATEST");
		expect(line).not.toContain("falling back to the CDN");
	});

	it("does not fall back to the CDN when the request itself timed out", async () => {
		const upstream = new S3Upstream({ baseUrl: CDN, bucket: "lucee-downloads", region: "eu-west-1", ...{ accessKeyId: "AKIATEST", secretAccessKey: "secret" } });
		const controller = new AbortController();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			controller.abort(new Error("timeout"));
			throw new Error("aborted");
		});
		await expect(upstream.fetch(`${CDN}${lex}`, { signal: controller.signal })).rejects.toThrow();
	});

	it("uses the CDN URL when the bucket name cannot be used", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		mockFetch({ ...baseRoutes(), [CDN + lex]: "lexbody" });
		const res = await call("/" + lex, {}, { ...FILL_S3, S3_UPSTREAM_BUCKET: "bad.bucket.name" });
		expect(res.status).toBe(200);
		expect(calls.some((c) => c.includes("amazonaws.com"))).toBe(false);
		expect(error).toHaveBeenCalled();
	});
});

describe("existence and HEAD checks use a ranged GET", () => {
	const lex = "org/lucee/redis-extension/2.0.0.1/redis-extension-2.0.0.1.lex";

	it("parses the total size from Content-Range", () => {
		expect(sizeOfContentRange("bytes 0-0/12345")).toBe(12345);
		expect(sizeOfContentRange("bytes */0")).toBe(0);
		expect(sizeOfContentRange("bytes 100-199/5000")).toBe(5000);
		expect(sizeOfContentRange("bytes 0-0/*")).toBeUndefined();
		expect(sizeOfContentRange(null)).toBeUndefined();
	});

	it("a client HEAD is one signed GET of the first byte, not a HEAD, and answers 200 with the object size and no body", async () => {
		const seen: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => {
				seen.push(req);
				return s3Route("lexbody")(req);
			}
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "HEAD" });
		expect(via).toBe("s3");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
		expect(response.headers.get("content-length")).toBe("7");
		expect(response.headers.get("etag")).toBe('"0123456789abcdef0123456789abcdef"');
		expect(response.headers.get("last-modified")).toBe("Tue, 27 Oct 2026 16:21:27 GMT");
		expect(response.headers.get("accept-ranges")).toBe("bytes");
		expect(response.headers.get("content-range")).toBeNull();
		expect(response.headers.get("x-amz-request-id")).toBeNull();
		expect(calls).toEqual([`GET ${S3_HOST}${lex}`]);
		const probe = seen[0];
		expect(probe.method).toBe("GET");
		expect(probe.headers.get("range")).toBe("bytes=0-0");
		expect(probe.headers.get("accept-encoding")).toBe("identity");
		expect(probe.headers.get("authorization")).toContain("SignedHeaders=accept-encoding;host;range;x-amz-content-sha256;x-amz-date,");
		expect(signatureOf(probe)).toBe(await expectedSignature(probe, "GET", lex));
		// a signature computed as HEAD, or as GET without Range, would not match
		expect(signatureOf(probe)).not.toBe(
			await (async () => {
				const url = new URL(probe.url);
				const amzDate = probe.headers.get("x-amz-date")!;
				const signed = await signV4({
					accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
					secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY,
					region: "eu-west-1",
					service: "s3",
					method: "HEAD",
					path: s3PathOfKey(lex),
					headers: { host: url.host, "x-amz-content-sha256": emptyHash, "x-amz-date": amzDate },
					payloadHash: emptyHash,
					amzDate
				});
				return signed.signature;
			})()
		);
	});

	it("a client GET signs and forwards a Range header and returns 206", async () => {
		const seen: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => {
				seen.push(req);
				return new Response("le", {
					status: 206,
					headers: {
						"content-range": "bytes 0-1/7",
						"content-length": "2",
						etag: '"0123456789abcdef0123456789abcdef"',
						"accept-ranges": "bytes"
					}
				});
			}
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "GET", headers: { range: "bytes=0-1" } });
		expect(via).toBe("s3");
		expect(response.status).toBe(206);
		expect(await response.text()).toBe("le");
		expect(response.headers.get("content-range")).toBe("bytes 0-1/7");
		expect(seen).toHaveLength(1);
		expect(seen[0].method).toBe("GET");
		expect(seen[0].headers.get("range")).toBe("bytes=0-1");
		expect(seen[0].headers.get("authorization")).toContain("SignedHeaders=accept-encoding;host;range;x-amz-content-sha256;x-amz-date,");
		expect(signatureOf(seen[0])).toBe(await expectedSignature(seen[0], "GET", lex));
	});

	it("a client HEAD with Range answers 206 from the size of a bytes=0-0 probe, without downloading the requested range", async () => {
		const seen: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => {
				seen.push(req);
				return s3Route("lexbody")(req);
			}
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "HEAD", headers: { range: "bytes=2-4" } });
		expect(via).toBe("s3");
		expect(response.status).toBe(206);
		expect(await response.text()).toBe("");
		expect(response.headers.get("content-range")).toBe("bytes 2-4/7");
		expect(response.headers.get("content-length")).toBe("3");
		expect(seen).toHaveLength(1);
		expect(seen[0].headers.get("range")).toBe("bytes=0-0");
	});

	it("an empty object (416 of bytes=0-0) is a HEAD 200 with content-length 0", async () => {
		mockFetch({ ...baseRoutes(), [S3_HOST + lex]: s3Route("") });
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "HEAD" });
		expect(via).toBe("s3");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-length")).toBe("0");
		expect(await response.text()).toBe("");
	});

	it("a 404 of the probe is a HEAD 404, without asking the CDN", async () => {
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404, headers: { "content-type": "application/xml" } })
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "HEAD" });
		expect(via).toBe("s3");
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("");
		expect(calls).toEqual([`GET ${S3_HOST}${lex}`]);
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org"))).toBe(false);
	});

	it("a 403 AccessDenied on a HEAD is treated as missing, in one request, without asking the CDN", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const xml = '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message><RequestId>R1</RequestId><HostId>H1</HostId></Error>';
		const seen: Request[] = [];
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: (req) => {
				seen.push(req);
				return new Response(xml, { status: 403 });
			},
			[CDN + lex]: "lexbody"
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: SECRETS.S3_UPSTREAM_ACCESS_KEY_ID,
			secretAccessKey: SECRETS.S3_UPSTREAM_SECRET_ACCESS_KEY
		});
		const { response, via } = await upstream.fetch(CDN + lex, { method: "HEAD" });
		expect(via).toBe("s3");
		expect(response.status).toBe(404);
		expect(seen).toHaveLength(1);
		expect(seen[0].method).toBe("GET");
		expect(seen[0].headers.get("range")).toBe("bytes=0-0");
		const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes("treated as missing"))!;
		expect(line).toContain(`upstream=s3 HEAD [${lex}] HTTP 403 [AccessDenied (Access Denied)], treated as missing`);
		expect(line).not.toContain("R1");
		expect(line).not.toContain("H1");
		expect(line).not.toContain(SECRETS.S3_UPSTREAM_ACCESS_KEY_ID);
		expect(line).not.toContain("falling back to the CDN");
		expect(calls.some((c) => c.includes("cdn-s3.lucee.org"))).toBe(false);
	});

	it("logs a SignatureDoesNotMatch on a GET and falls back to the CDN", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockFetch({
			...baseRoutes(),
			[S3_HOST + lex]: () =>
				new Response("<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match</Message><AWSAccessKeyId>AKIATEST</AWSAccessKeyId></Error>", { status: 403 }),
			[CDN + lex]: "lexbody"
		});
		const upstream = new S3Upstream({
			baseUrl: CDN,
			bucket: "lucee-downloads",
			region: "eu-west-1",
			accessKeyId: "AKIATEST",
			secretAccessKey: "secret"
		});
		const { response, via } = await upstream.fetch(CDN + lex);
		expect(via).toBe("cdn");
		expect(await response.text()).toBe("lexbody");
		const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes("falling back to the CDN"))!;
		expect(line).toContain("HTTP 403 [SignatureDoesNotMatch (The request signature we calculated does not match)]");
		expect(line).not.toContain("AWSAccessKeyId");
	});
});

describe("toPublicOriginUrl", () => {
	it("rewrites the origin host to the public host and leaves other URLs alone", () => {
		expect(toPublicOriginUrl("https://cdn-s3.lucee.org/org/lucee/a.jar")).toBe("https://cdn.lucee.org/org/lucee/a.jar");
		expect(toPublicOriginUrl("https://cdn-s3.lucee.org/lucee-light-6.2.0.321.jar?x=1")).toBe("https://cdn.lucee.org/lucee-light-6.2.0.321.jar?x=1");
		expect(toPublicOriginUrl("https://cdn.lucee.org/org/lucee/a.jar")).toBe("https://cdn.lucee.org/org/lucee/a.jar");
		expect(toPublicOriginUrl("https://github.com/lucee/Lucee/releases/download/7.1.2.195/lucee-7.1.2.195.jar")).toBe(
			"https://github.com/lucee/Lucee/releases/download/7.1.2.195/lucee-7.1.2.195.jar"
		);
		expect(toPublicOriginUrl("not a url")).toBe("not a url");
	});
});
