// Where an R2 miss is read from: 1. the S3 bucket (signed requests, see the Maven bridge's
// s3-upstream.ts), 2. the HTTP upstream (CDN_UPSTREAM_URL), which serves the same bucket.
import { S3Upstream, amzDateOf, s3HostOf, signV4, type UpstreamFetcher, type UpstreamResult } from "../../maven-bridge-worker/src/s3-upstream";
import type { CdnConfig } from "./config";

/** set on every request this worker sends to the HTTP upstream; a request carrying it is refused (loop) */
export const HOP_HEADER = "x-lucee-cdn-hop";
export const USER_AGENT = "lucee-cdn-worker";

const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** URL of a bucket key below a base URL, every path segment encoded */
export function urlOfKey(base: string, key: string): string {
	return base + key.split("/").map(encodeURIComponent).join("/");
}

/** hosts a followed redirect of the HTTP upstream may end on; anything else is not the bucket */
function isBucketAnswer(response: Response, upstreamUrl: string): boolean {
	if (!response.redirected) return true;
	try {
		return new URL(response.url).hostname === new URL(upstreamUrl).hostname;
	} catch {
		return false;
	}
}

function notFound(): Response {
	return new Response(null, { status: 404 });
}

/**
 * The fetcher for bucket keys below `cdnUpstreamUrl`: S3 first, then the HTTP upstream. Every
 * upstream request carries HOP_HEADER. A redirect of the HTTP upstream that leaves its host (e.g.
 * a redirect rule to Maven Central or GitHub) is not the bucket object and counts as a miss.
 * Without a usable HTTP upstream only S3 is asked.
 */
export class BucketUpstream implements UpstreamFetcher {
	private readonly s3: S3Upstream;

	constructor(private readonly config: CdnConfig) {
		this.s3 = new S3Upstream({
			// keys are mapped below this URL; with no HTTP upstream a placeholder that is never fetched
			baseUrl: config.cdnUpstreamUrl || "https://bucket.invalid/",
			bucket: config.s3.bucket,
			region: config.s3.region,
			accessKeyId: config.s3.accessKeyId,
			secretAccessKey: config.s3.secretAccessKey
		});
	}

	get base(): string {
		return this.config.cdnUpstreamUrl || "https://bucket.invalid/";
	}

	urlOf(key: string): string {
		return urlOfKey(this.base, key);
	}

	async fetch(url: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<UpstreamResult> {
		const headers = { "user-agent": USER_AGENT, ...init.headers, [HOP_HEADER]: "1" };
		if (!this.config.cdnUpstreamUrl.length) {
			// S3 only: the placeholder host must never be fetched; with no source at all nothing is "missing"
			if (!this.s3.enabled) return { response: new Response(null, { status: 502 }), via: "direct" };
		}
		let result: UpstreamResult;
		try {
			result = await this.s3.fetch(url, { ...init, headers });
		} catch (e) {
			// with no HTTP upstream, S3's own fallback points at the placeholder host
			if (this.config.cdnUpstreamUrl.length || init.signal?.aborted) throw e;
			return { response: new Response(null, { status: 502 }), via: "direct" };
		}
		if (result.via === "s3") return result;
		if (!this.config.cdnUpstreamUrl.length) {
			await result.response.body?.cancel();
			return { response: new Response(null, { status: 502 }), via: "direct" };
		}
		if (!isBucketAnswer(result.response, this.config.cdnUpstreamUrl)) {
			console.log(`lucee-cdn upstream=cdn [${url}] redirected to [${result.response.url}], treated as a miss`);
			await result.response.body?.cancel();
			return { response: notFound(), via: result.via };
		}
		return result;
	}
}

/** the bucket listing at "/" (ListObjects, first page, no parameters): signed S3 request, else the HTTP upstream */
export async function fetchRootListing(config: CdnConfig): Promise<Response | null> {
	const host = s3HostOf(config.s3.bucket, config.s3.region);
	if (host && config.s3.accessKeyId && config.s3.secretAccessKey) {
		try {
			const amzDate = amzDateOf(new Date());
			const signed = await signV4({
				accessKeyId: config.s3.accessKeyId,
				secretAccessKey: config.s3.secretAccessKey,
				region: config.s3.region,
				service: "s3",
				method: "GET",
				path: "/",
				headers: { host, "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": amzDate },
				payloadHash: EMPTY_PAYLOAD_SHA256,
				amzDate
			});
			const res = await fetch(`https://${host}/`, {
				redirect: "manual",
				headers: { "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": amzDate, authorization: signed.authorization }
			});
			if (res.status === 200) return new Response(res.body, { status: 200, headers: { "content-type": "application/xml" } });
			await res.body?.cancel();
			console.warn(`lucee-cdn S3 listing HTTP ${res.status}, trying the HTTP upstream`);
		} catch (e) {
			console.warn("lucee-cdn S3 listing failed", e);
		}
	}
	if (!config.cdnUpstreamUrl.length) return null;
	const res = await fetch(config.cdnUpstreamUrl, { redirect: "manual", headers: { "user-agent": USER_AGENT, [HOP_HEADER]: "1" } });
	if (res.status !== 200) {
		await res.body?.cancel();
		return null;
	}
	return new Response(res.body, { status: 200, headers: { "content-type": "application/xml" } });
}
