// Reads artifacts straight from the S3 bucket behind the HTTP origin (AWS Signature Version 4),
// instead of going through the origin host. Used for everything the worker fetches from the CDN
// upstream: existence and metadata checks, the R2 fill on a miss (GET) and checksum downloads (GET).
//
// - Needs the secrets S3_UPSTREAM_ACCESS_KEY_ID and S3_UPSTREAM_SECRET_ACCESS_KEY. Without
//   them every request goes to the CDN URL as before.
// - An S3 key is the path of the CDN URL (org/lucee/..., or a flat name such as 6.2.0.321.lco):
//   the bucket is served at the root of the HTTP origin. R2_SNAPSHOT_PREFIX only exists in R2.
// - Existence and client HEAD requests are a signed GET with Range: bytes=0-0 (not a HEAD):
//   size comes from Content-Range, and the body is discarded. Client HEAD still answers 200/404
//   with no body. A full GET (R2 fill, checksum, pass-through) stays a GET, with a client Range
//   signed and forwarded when present.
// - Answers are rebuilt from a short list of headers: no x-amz-* headers and no S3 error XML
//   ever leave this module. 404 stays 404. A 403 AccessDenied (a missing key when the IAM user
//   has no s3:ListBucket) is treated as 404. Any other S3 failure, including SignatureDoesNotMatch,
//   falls back to the CDN URL.
import type { BridgeConfig } from "./config";

export const DEFAULT_S3_UPSTREAM_URL = "https://cdn-s3.lucee.org/";
/** hostname of DEFAULT_S3_UPSTREAM_URL; download URLs shown to clients use PUBLIC_ORIGIN_HOST instead */
export const ORIGIN_HOST = "cdn-s3.lucee.org";
export const PUBLIC_ORIGIN_HOST = "cdn.lucee.org";
export const PUBLIC_ORIGIN_URL = "https://cdn.lucee.org/";

/** rewrite a URL on the origin host to the public host; other URLs are left as they are */
export function toPublicOriginUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.hostname.toLowerCase() === ORIGIN_HOST) {
			parsed.hostname = PUBLIC_ORIGIN_HOST;
			return parsed.href;
		}
	} catch {
		/* not a URL */
	}
	return url;
}
export const DEFAULT_S3_UPSTREAM_BUCKET = "lucee-downloads";
export const DEFAULT_S3_UPSTREAM_REGION = "eu-west-1";

/** which source answered: the S3 bucket, the CDN URL, or an URL that is not part of the S3 mapping (e.g. GitHub Releases) */
export type UpstreamVia = "s3" | "cdn" | "direct";

export interface UpstreamResult {
	response: Response;
	via: UpstreamVia;
}

export interface UpstreamFetcher {
	/** GET or HEAD of an upstream URL; follows redirects for plain requests */
	fetch(url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<UpstreamResult>;
}

export interface S3UpstreamSettings {
	/** the CDN origin the bucket is served at; URLs below it are mapped to S3 keys */
	baseUrl: string;
	bucket: string;
	region: string;
	/** both set = S3 is used */
	accessKeyId: string;
	secretAccessKey: string;
}

// --- Signature Version 4 ---

const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const encoder = new TextEncoder();

/** headers forwarded to S3 (and signed) when the caller set them */
const FORWARD_TO_S3 = ["range", "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "content-type", "content-md5"];

function toHex(buffer: ArrayBuffer): string {
	let out = "";
	for (const b of new Uint8Array(buffer)) out += b.toString(16).padStart(2, "0");
	return out;
}

async function sha256Hex(value: string): Promise<string> {
	return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function hmac(key: CryptoKey, data: string): Promise<ArrayBuffer> {
	return crypto.subtle.sign("HMAC", key, encoder.encode(data));
}

function importHmacKey(raw: ArrayBuffer | Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** the derived signing key is the same for a whole day: only the latest one is kept */
let signingKeyCache: { id: string; key: Promise<CryptoKey> } | undefined;

function signingKey(secretAccessKey: string, date: string, region: string, service: string): Promise<CryptoKey> {
	const id = `${secretAccessKey}\n${date}\n${region}\n${service}`;
	if (signingKeyCache?.id === id) return signingKeyCache.key;
	const key = (async () => {
		let k = await importHmacKey(encoder.encode("AWS4" + secretAccessKey));
		for (const part of [date, region, service, "aws4_request"]) k = await importHmacKey(await hmac(k, part));
		return k;
	})();
	signingKeyCache = { id, key };
	// a failed derivation must not stay cached
	key.catch(() => {
		if (signingKeyCache?.key === key) signingKeyCache = undefined;
	});
	return key;
}

export interface SignInput {
	accessKeyId: string;
	secretAccessKey: string;
	region: string;
	service: string;
	method: string;
	/** the canonical (already URI-encoded) path, starting with "/" */
	path: string;
	/** the canonical query string, "" = none */
	query?: string;
	/** every header to sign, including host, x-amz-date and x-amz-content-sha256 (names are lower-cased here) */
	headers: Record<string, string>;
	/** hex SHA-256 of the body */
	payloadHash: string;
	/** ISO 8601 basic format, e.g. 20130524T000000Z */
	amzDate: string;
}

export interface Signed {
	authorization: string;
	signature: string;
	signedHeaders: string;
}

/** AWS Signature Version 4 "Authorization" header value for a request. */
export async function signV4(input: SignInput): Promise<Signed> {
	const date = input.amzDate.slice(0, 8);
	const names = Object.keys(input.headers)
		.map((n) => n.toLowerCase())
		.sort();
	const lower = new Map(Object.entries(input.headers).map(([n, v]) => [n.toLowerCase(), v.trim().replace(/\s+/g, " ")]));
	const canonicalHeaders = names.map((n) => `${n}:${lower.get(n)}\n`).join("");
	const signedHeaders = names.join(";");
	const canonicalRequest = [input.method, input.path, input.query ?? "", canonicalHeaders, signedHeaders, input.payloadHash].join("\n");
	const scope = `${date}/${input.region}/${input.service}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
	const key = await signingKey(input.secretAccessKey, date, input.region, input.service);
	const signature = toHex(await hmac(key, stringToSign));
	return {
		authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
		signature,
		signedHeaders
	};
}

/** "20130524T000000Z" for a date */
export function amzDateOf(date: Date): string {
	return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

// --- key mapping ---

/** RFC 3986 encoding of one path segment, as S3 expects it in the canonical request (encodeURIComponent plus !'()*) */
function encodeSegment(segment: string): string {
	return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** canonical S3 path of an object key: "/" + the key with every segment encoded */
export function s3PathOfKey(key: string): string {
	return "/" + key.split("/").map(encodeSegment).join("/");
}

/**
 * S3 key of a CDN URL: its path below `baseUrl`, URL-decoded; undefined when the URL is not below the
 * base, or has no file name (a directory listing, which S3 does not have).
 */
export function s3KeyOfUrl(baseUrl: string, url: string): string | undefined {
	let base: URL;
	let target: URL;
	try {
		base = new URL(baseUrl);
		target = new URL(url);
	} catch {
		return undefined;
	}
	if (target.origin !== base.origin) return undefined;
	const basePath = base.pathname.endsWith("/") ? base.pathname : base.pathname + "/";
	if (!target.pathname.startsWith(basePath)) return undefined;
	const rest = target.pathname.slice(basePath.length);
	if (!rest.length || rest.endsWith("/")) return undefined;
	try {
		return decodeURIComponent(rest);
	} catch {
		return undefined;
	}
}

/** virtual-hosted style host of the bucket; undefined for a name that cannot be used that way (dots break the certificate) */
export function s3HostOf(bucket: string, region: string): string | undefined {
	if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]+$/.test(region)) return undefined;
	return `${bucket}.s3.${region}.amazonaws.com`;
}

// --- fetcher ---

/** headers an S3 answer may pass on; everything else (x-amz-*, server, ...) is dropped */
const PASS_HEADERS = ["content-type", "content-length", "content-encoding", "etag", "last-modified", "accept-ranges", "content-range"];

function sanitized(res: Response): Response {
	const headers = new Headers();
	for (const name of PASS_HEADERS) {
		const value = res.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	if (res.status === 404 || !res.body) return new Response(null, { status: res.status, headers });
	// the body is passed on as it is: it keeps the known length R2 needs for a streamed put
	return new Response(res.body, { status: res.status, headers });
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const lower = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === lower) return v;
	}
	return undefined;
}

/** total object size from a Content-Range ("bytes 0-0/12345", or "bytes *" + "/0" for an empty object) */
export function sizeOfContentRange(header: string | null): number | undefined {
	if (!header) return undefined;
	const m = /^bytes (?:\d+-\d+|\*)\/(\d+|\*)$/i.exec(header.trim());
	if (!m || m[1] === "*") return undefined;
	return Number(m[1]);
}

/** one HTTP byte range against an object of `size`; undefined when the header is not a usable single range */
function satisfiedRange(range: string, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
	const value = range.trim();
	const suffix = /^bytes=-(\d+)$/i.exec(value);
	if (suffix) {
		const n = Number(suffix[1]);
		if (n === 0 || size === 0) return "unsatisfiable";
		const length = Math.min(n, size);
		return { start: size - length, end: size - 1 };
	}
	const m = /^bytes=(\d+)-(\d+)?$/i.exec(value);
	if (!m) return undefined;
	const start = Number(m[1]);
	const end = m[2] !== undefined ? Number(m[2]) : size - 1;
	if (size === 0 || start >= size || end < start) return "unsatisfiable";
	return { start, end: Math.min(end, size - 1) };
}

function missing(): Response {
	return new Response(null, { status: 404 });
}

/**
 * Client HEAD answer from a probe GET (Range: bytes=0-0). The 1-byte body is discarded.
 * Size comes from Content-Range (or Content-Length on a 200). A 416 for an empty object is an
 * empty object. A client Range is applied to that size; it is not sent to S3.
 */
async function headFromProbe(res: Response, clientRange?: string): Promise<Response> {
	const headers = new Headers();
	for (const name of ["content-type", "etag", "last-modified", "accept-ranges", "content-encoding"]) {
		const value = res.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	if (!headers.has("accept-ranges")) headers.set("accept-ranges", "bytes");

	if (res.status === 404) {
		await res.body?.cancel();
		return new Response(null, { status: 404, headers });
	}
	if (res.status === 304) {
		await res.body?.cancel();
		return new Response(null, { status: 304, headers });
	}

	const fromRange = sizeOfContentRange(res.headers.get("content-range"));
	const fromLength = res.status === 200 || res.status === 416 ? Number(res.headers.get("content-length") ?? NaN) : NaN;
	const total = fromRange ?? (Number.isFinite(fromLength) ? fromLength : undefined);
	await res.body?.cancel();

	if (total === undefined || total < 0) {
		const length = res.headers.get("content-length");
		if (res.status === 200 && length !== null) headers.set("content-length", length);
		return new Response(null, { status: 200, headers });
	}

	if (clientRange) {
		const span = satisfiedRange(clientRange, total);
		if (span === undefined || span === "unsatisfiable") {
			headers.set("content-range", `bytes */${total}`);
			return new Response(null, { status: 416, headers });
		}
		headers.set("content-range", `bytes ${span.start}-${span.end}/${total}`);
		headers.set("content-length", String(span.end - span.start + 1));
		return new Response(null, { status: 206, headers });
	}

	headers.set("content-length", String(total));
	return new Response(null, { status: 200, headers });
}

export const plainUpstream: UpstreamFetcher = {
	async fetch(url, init = {}) {
		const response = await fetch(url, { redirect: "follow", ...init });
		return { response, via: "direct" };
	}
};

let loggedMissingCredentials = false;

/** "Code (Message)" of an S3 error answer, e.g. "AccessDenied (Access Denied)"; only these two fields, nothing else of the XML */
async function s3ErrorOf(res: Response): Promise<string> {
	try {
		const text = (await res.text()).slice(0, 4000);
		const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1];
		const message = /<Message>([^<]{1,200})<\/Message>/.exec(text)?.[1];
		return code ? (message ? `${code} (${message})` : code) : "no error code in the answer";
	} catch {
		return "answer not readable";
	}
}

function isAccessDenied(error: string): boolean {
	return error === "AccessDenied" || error.startsWith("AccessDenied ");
}

export class S3Upstream implements UpstreamFetcher {
	constructor(private readonly settings: S3UpstreamSettings) {}

	/** true when the secrets are set: requests below baseUrl go to S3 */
	get enabled(): boolean {
		return this.settings.accessKeyId.length > 0 && this.settings.secretAccessKey.length > 0;
	}

	private async fromS3(key: string, host: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
		const requested = (init.method ?? "GET").toUpperCase();
		const probe = requested === "HEAD";
		const method = "GET";
		const path = s3PathOfKey(key);
		const amzDate = amzDateOf(new Date());
		const signedHeaders: Record<string, string> = {
			host,
			"x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
			"x-amz-date": amzDate,
			// so S3 does not gzip a 1-byte range or an error body (that would hide the real length)
			"accept-encoding": "identity"
		};
		if (probe) {
			signedHeaders.range = "bytes=0-0";
			for (const name of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since"]) {
				const value = headerOf(init.headers, name);
				if (value !== undefined) signedHeaders[name] = value;
			}
		} else {
			for (const name of FORWARD_TO_S3) {
				const value = headerOf(init.headers, name);
				if (value !== undefined) signedHeaders[name] = value;
			}
		}
		const signed = await signV4({
			accessKeyId: this.settings.accessKeyId,
			secretAccessKey: this.settings.secretAccessKey,
			region: this.settings.region,
			service: "s3",
			method,
			path,
			headers: signedHeaders,
			payloadHash: EMPTY_PAYLOAD_SHA256,
			amzDate
		});
		const requestHeaders: Record<string, string> = { ...signedHeaders, authorization: signed.authorization };
		delete requestHeaders.host;
		return fetch(`https://${host}${path}`, {
			method,
			// a redirect (e.g. a wrong region) would drop the signature: treated as a failure below
			redirect: "manual",
			headers: requestHeaders,
			signal: init.signal
		});
	}

	async fetch(url: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<UpstreamResult> {
		const key = s3KeyOfUrl(this.settings.baseUrl, url);
		if (key === undefined) return plainUpstream.fetch(url, init);
		const method = (init.method ?? "GET").toUpperCase();
		const download = method === "GET";

		const host = this.enabled ? s3HostOf(this.settings.bucket, this.settings.region) : undefined;
		if (!host) {
			if (download) {
				if (this.enabled) console.error(`maven-bridge upstream=cdn GET [${key}]: S3_UPSTREAM_BUCKET/REGION are not usable, S3 is not used`);
				else if (!loggedMissingCredentials) {
					loggedMissingCredentials = true;
					console.warn("maven-bridge S3 upstream is off: S3_UPSTREAM_ACCESS_KEY_ID / S3_UPSTREAM_SECRET_ACCESS_KEY are not set, misses are fetched from the CDN");
				}
				console.log(`maven-bridge upstream=cdn GET [${key}] (S3 not configured)`);
			}
			const result = await plainUpstream.fetch(url, init);
			return { response: result.response, via: "cdn" };
		}

		let reason: string;
		try {
			const res = await this.fromS3(key, host, init);
			if (res.status === 200 || res.status === 206 || res.status === 304 || res.status === 404 || res.status === 416) {
				if (download) console.log(`maven-bridge upstream=s3 GET [${key}] HTTP ${res.status}`);
				const response = method === "HEAD" ? await headFromProbe(res, headerOf(init.headers, "range")) : sanitized(res);
				return { response, via: "s3" };
			}
			if (res.status === 403) {
				const error = await s3ErrorOf(res);
				if (isAccessDenied(error)) {
					console.warn(`maven-bridge upstream=s3 ${method} [${key}] HTTP 403 [${error}], treated as missing`);
					return { response: missing(), via: "s3" };
				}
				reason = `HTTP 403 [${error}]`;
			} else {
				// not the object, not a clean "missing": credentials, policy, region or an S3 outage; the answer is never used,
				// only its error code goes to the log
				reason = `HTTP ${res.status}`;
				reason += ` [${await s3ErrorOf(res)}]`;
			}
		} catch (e) {
			if (init.signal?.aborted) throw e;
			reason = "request failed";
			console.warn(`maven-bridge S3 ${method} [${key}] failed`, e);
		}
		console.warn(`maven-bridge upstream=s3 ${method} [${key}] ${reason}, falling back to the CDN`);
		if (download) console.log(`maven-bridge upstream=cdn GET [${key}] (S3 fallback)`);
		const result = await plainUpstream.fetch(url, init);
		return { response: result.response, via: "cdn" };
	}
}

/** the fetcher of a request: S3 for the CDN origin when the secrets are set, the CDN URL otherwise */
export function createUpstreamFetcher(config: BridgeConfig): UpstreamFetcher {
	return new S3Upstream(config.s3Upstream);
}
