#!/usr/bin/env node
// Copies the files of the S3 bucket root (flat names such as lucee-light-6.2.0.321.jar, 6.2.0.321.lco,
// robots.txt, ...) and express-templates/ into the R2 bucket the CDN worker and the Maven bridge share,
// plus a copy of the bucket listing at "/" (_lucee-cdn/root-listing.xml). After this the CDN worker can
// answer the root without S3 (S3_FALLBACK=false).
//
//   - dry run by default: lists what would be copied and writes nothing. Copy with --copy (or DRY_RUN=false).
//   - idempotent: a file the worker already finds in R2 (any of its read keys, same size, same ETag when both
//     are a plain MD5) is skipped; a read key with other bytes is reported as a conflict and never overwritten.
//   - keys follow src/keys.ts (scripts/root-keys.mjs): flat core names go to their Maven-layout key unless
//     they are divergent, everything else to its own key. artifacts/ (redirected) is left out.
//   - after each copy the R2 object is checked: same size, ETag = MD5 of the bytes read from S3 (and = the
//     S3 ETag when that is a plain MD5).
//
// Environment (credentials never on the command line):
//   S3_BUCKET (lucee-downloads), S3_REGION (eu-west-1)
//   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY   optional: signed S3 reads; without them the public endpoint is read
//   R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
//       required for --copy; in a dry run without them R2 is not checked (everything is listed as "copy")
//   R2_SNAPSHOT_PREFIX (snapshots/)
//   ROOT_SNAPSHOTS     skip (default) | expire | keep   see planRootKey() in root-keys.mjs
//   S3_READ_BASE_URL   optional HTTP base read instead of S3 when the S3 GET of a file fails (e.g. HTTP 403);
//                      redirects are followed, the bytes still have to match the listed size and the S3 ETag.
//                      lucee-express-*.zip files that the read base redirects to a GitHub release asset with
//                      other bytes are skipped (skip:github-release), not copied
//   COPY_CONCURRENCY   default 8
//   COPY_REPORT        optional path of a JSON report
//   GITHUB_STEP_SUMMARY  set by GitHub Actions: the summary table is appended
//
//   node --experimental-strip-types scripts/copy-root-to-r2.mjs            # dry run
//   node --experimental-strip-types scripts/copy-root-to-r2.mjs --copy

import { createHash, createHmac } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { ROOT_LISTING_KEY, categoryOf, planRootKey } from "./root-keys.mjs";

const argv = process.argv.slice(2);
const env = (name, fallback = "") => (process.env[name] ?? fallback).trim();
const COPY = argv.includes("--copy") || env("DRY_RUN").toLowerCase() === "false";
const CONCURRENCY = Math.max(1, Number(env("COPY_CONCURRENCY", "8")) || 8);
const SNAPSHOTS = env("ROOT_SNAPSHOTS", "skip");
const PREFIXES = ["", "express-templates/"];
const readBase = env("S3_READ_BASE_URL").replace(/\/+$/, "");
const isExpressZip = (key) => /^lucee-express-[^/]+\.zip$/.test(key);
const fromGitHubRelease = (url) => {
	try {
		const h = new URL(url).hostname.toLowerCase();
		return h === "github.com" || h.endsWith(".github.com") || h === "githubusercontent.com" || h.endsWith(".githubusercontent.com");
	} catch {
		return false;
	}
};

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const md5Hex = (data) => createHash("md5").update(data).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();
const plainEtag = (etag) => {
	const e = String(etag ?? "").replace(/^\s*W\//i, "").replaceAll('"', "").toLowerCase();
	return /^[0-9a-f]{32}$/.test(e) ? e : "";
};

function uriEncode(value) {
	return encodeURIComponent(value).replaceAll(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** S3-API client: virtual-host style for AWS, path style for an endpoint (R2) */
function client({ endpoint = "", region, bucket, accessKeyId = "", secretAccessKey = "" }) {
	const base = endpoint ? endpoint.replace(/\/+$/, "") : "https://" + bucket + ".s3." + region + ".amazonaws.com";
	const host = new URL(base).host;
	const prefix = endpoint ? "/" + bucket : "";
	async function request(method, key, { query = "", headers = {}, body } = {}) {
		const path = prefix + "/" + key.split("/").map(uriEncode).join("/");
		const url = base + path + (query ? "?" + query : "");
		const all = { ...headers };
		if (accessKeyId && secretAccessKey) {
			const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
			const day = now.slice(0, 8);
			const bodyHash = body ? sha256Hex(body) : sha256Hex("");
			const signed = { host, "x-amz-date": now, "x-amz-content-sha256": bodyHash, ...headers };
			const names = Object.keys(signed).map((n) => n.toLowerCase()).sort();
			const lower = Object.fromEntries(Object.entries(signed).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
			const qs = [...new URLSearchParams(query).entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			const canonical = [method, path, qs.map(([k, v]) => uriEncode(k) + "=" + uriEncode(v)).join("&"), names.map((n) => n + ":" + lower[n] + "\n").join(""), names.join(";"), bodyHash].join("\n");
			const scope = day + "/" + region + "/s3/aws4_request";
			const toSign = ["AWS4-HMAC-SHA256", now, scope, sha256Hex(canonical)].join("\n");
			const kSigning = hmac(hmac(hmac(hmac("AWS4" + secretAccessKey, day), region), "s3"), "aws4_request");
			const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
			Object.assign(all, { "x-amz-date": now, "x-amz-content-sha256": bodyHash });
			all.authorization = "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope + ", SignedHeaders=" + names.join(";") + ", Signature=" + signature;
		}
		for (let attempt = 1; ; attempt++) {
			try {
				const res = await fetch(url, { method, headers: all, body, signal: AbortSignal.timeout(300_000) });
				if (res.status < 500 || attempt >= 4) return res;
				await res.body?.cancel();
			} catch (e) {
				if (attempt >= 4) throw e;
			}
			await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
		}
	}
	return {
		bucket,
		request,
		async head(key) {
			const res = await request("HEAD", key);
			if (res.status === 404) return undefined;
			if (!res.ok) throw new Error("HEAD " + bucket + "/" + key + " HTTP " + res.status);
			const size = Number(res.headers.get("content-length") ?? 0);
			const etag = res.headers.get("etag") ?? "";
			if (size > 0 && plainEtag(etag)) return { size, etag };
			// unreliable HEAD (size 0 or no plain MD5 ETag): read the bytes and compute both
			const get = await request("GET", key);
			if (get.status === 404) return undefined;
			if (!get.ok) throw new Error("GET " + bucket + "/" + key + " HTTP " + get.status);
			const buf = Buffer.from(await get.arrayBuffer());
			if (buf.length === 0 && size === 0) return { size, etag };
			return { size: buf.length, etag: md5Hex(buf) };
		},
		async list(listPrefix) {
			const out = [];
			let token = "";
			do {
				const params = new URLSearchParams({ "list-type": "2", prefix: listPrefix, delimiter: "/", "max-keys": "1000" });
				if (token) params.set("continuation-token", token);
				const res = await request("GET", "", { query: params.toString() });
				const text = await res.text();
				if (!res.ok) throw new Error("ListObjectsV2 " + bucket + "/" + listPrefix + " HTTP " + res.status + ": " + text.slice(0, 300));
				for (const m of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
					const key = decodeXml(m[1].match(/<Key>([^<]*)<\/Key>/)?.[1] ?? "");
					out.push({ key, size: Number(m[1].match(/<Size>(\d+)<\/Size>/)?.[1] ?? 0), etag: decodeXml(m[1].match(/<ETag>([^<]*)<\/ETag>/)?.[1] ?? "") });
				}
				token = /<IsTruncated>true<\/IsTruncated>/.test(text) ? decodeXml(text.match(/<NextContinuationToken>([^<]+)</)?.[1] ?? "") : "";
			} while (token);
			return out;
		}
	};
}

function decodeXml(v) {
	return v.replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

async function pool(items, limit, fn) {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			await fn(items[i], i);
		}
	}));
}

/** same bytes: same size, and the same MD5 when both ETags are one */
export function sameObject(a, b) {
	if (!a || !b || a.size !== b.size) return false;
	const ea = plainEtag(a.etag), eb = plainEtag(b.etag);
	return !ea || !eb || ea === eb;
}

const gb = (n) => (n / 1e9).toFixed(2) + " GB";

async function main() {
	const s3 = client({ region: env("S3_REGION", "eu-west-1"), bucket: env("S3_BUCKET", "lucee-downloads"), accessKeyId: env("AWS_ACCESS_KEY_ID"), secretAccessKey: env("AWS_SECRET_ACCESS_KEY") });
	const r2Ready = ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].every((n) => env(n));
	if (COPY && !r2Ready) throw new Error("--copy needs R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY");
	const r2 = r2Ready ? client({ endpoint: env("R2_ENDPOINT"), region: "auto", bucket: env("R2_BUCKET"), accessKeyId: env("R2_ACCESS_KEY_ID"), secretAccessKey: env("R2_SECRET_ACCESS_KEY") }) : undefined;
	const snapshotPrefix = env("R2_SNAPSHOT_PREFIX", "snapshots/");
	console.log((COPY ? "COPY" : "DRY RUN") + ": s3://" + s3.bucket + " root + express-templates/ -> " + (r2 ? "r2://" + r2.bucket : "R2 (not checked: no R2 credentials)") + ", snapshots=" + SNAPSHOTS);

	const objects = [];
	for (const p of PREFIXES) objects.push(...(await s3.list(p)));
	const rows = objects.map((o) => ({ ...o, ...planRootKey(o.key, { snapshotPrefix, snapshots: SNAPSHOTS }), category: categoryOf(o.key) }));

	// state in R2: present (any read key with the same bytes), conflict (a read key with other bytes), copy
	await pool(rows, CONCURRENCY * 4, async (row) => {
		if (row.skip) return void (row.state = "skip:" + row.skip);
		if (!r2) return void (row.state = "copy");
		for (const k of row.readKeys.includes(row.destKey) ? row.readKeys : [row.destKey, ...row.readKeys]) {
			const h = await r2.head(k);
			if (!h) continue;
			if (sameObject(row, h)) return void ((row.state = "present"), (row.foundAt = k));
			row.state = "conflict";
			row.foundAt = k;
			row.found = h;
			return;
		}
		row.state = "copy";
	});

	let errors = 0;
	if (COPY) {
		const todo = rows.filter((r) => r.state === "copy");
		let done = 0;
		await pool(todo, CONCURRENCY, async (row) => {
			try {
				let get = await s3.request("GET", row.key);
				let source = "S3";
				if (!get.ok && readBase) {
					const s3Status = get.status;
					await get.body?.cancel();
					get = await fetch(readBase + "/" + row.key.split("/").map(uriEncode).join("/"), { redirect: "follow", signal: AbortSignal.timeout(300_000) });
					source = "read base";
					if (!get.ok) throw new Error("GET HTTP " + s3Status + " from S3, HTTP " + get.status + " from the read base");
				}
				if (!get.ok) throw new Error("GET HTTP " + get.status);
				const buf = Buffer.from(await get.arrayBuffer());
				if (source !== "S3") row.source = source;
				const md5 = md5Hex(buf);
				const s3Md5 = plainEtag(row.etag);
				const differs = buf.length !== row.size || Boolean(s3Md5 && s3Md5 !== md5);
				if (differs && source !== "S3" && isExpressZip(row.key) && fromGitHubRelease(get.url)) {
					row.state = "skip:github-release";
					row.error = "read base redirects to a GitHub release asset with other bytes (" + buf.length + " bytes, listed " + row.size + ")";
					console.log("SKIP " + row.key + ": " + row.error);
					return;
				}
				if (buf.length !== row.size) throw new Error("read " + buf.length + " bytes from " + source + ", listed " + row.size);
				if (s3Md5 && s3Md5 !== md5) throw new Error("bytes read do not match the S3 ETag");
				const put = await r2.request("PUT", row.destKey, { headers: { "content-type": get.headers.get("content-type") || "application/octet-stream", "content-length": String(buf.length) }, body: buf });
				if (!put.ok) throw new Error("PUT HTTP " + put.status + ": " + (await put.text()).slice(0, 200));
				const check = await r2.head(row.destKey);
				if (!check || check.size !== row.size || plainEtag(check.etag) !== md5) throw new Error("verification failed: R2 has " + JSON.stringify(check));
				row.state = "copied";
			} catch (e) {
				row.state = "error";
				row.error = String(e?.message ?? e);
				errors++;
				console.error("ERROR " + row.key + " -> " + row.destKey + ": " + row.error);
			}
			if (++done % 100 === 0) console.log("copied " + done + "/" + todo.length);
		});
	}

	// the bucket listing at "/" (what the worker answered from S3: ListObjects, first page)
	const listing = await s3.request("GET", "");
	const listingBody = Buffer.from(await listing.arrayBuffer());
	if (!listing.ok) throw new Error("bucket listing HTTP " + listing.status);
	const listingRow = { key: "/", destKey: ROOT_LISTING_KEY, size: listingBody.length, etag: md5Hex(listingBody), category: "bucket listing" };
	const current = r2 ? await r2.head(ROOT_LISTING_KEY) : undefined;
	listingRow.state = !r2 ? "copy" : current && sameObject(listingRow, current) ? "present" : "copy";
	if (COPY && listingRow.state === "copy") {
		const put = await r2.request("PUT", ROOT_LISTING_KEY, { headers: { "content-type": "application/xml", "content-length": String(listingBody.length) }, body: listingBody });
		// checked by reading the stored bytes back and comparing them with the bytes that were written
		const back = put.ok ? await r2.request("GET", ROOT_LISTING_KEY) : undefined;
		const stored = back?.ok ? Buffer.from(await back.arrayBuffer()) : undefined;
		if (stored && stored.length === listingBody.length && md5Hex(stored) === listingRow.etag) listingRow.state = "copied";
		else ((listingRow.state = "error"), errors++, console.error("ERROR bucket listing: PUT HTTP " + put.status + (back ? ", read back HTTP " + back.status + (stored ? ", " + stored.length + " bytes, md5 " + md5Hex(stored) : "") : "") + ", written " + listingBody.length + " bytes, md5 " + listingRow.etag));
	}
	rows.push(listingRow);

	// summary per category and state
	const table = new Map();
	for (const r of rows) {
		const t = table.get(r.category) ?? {};
		const s = (t[r.state] ??= { n: 0, bytes: 0 });
		s.n++;
		s.bytes += r.size;
		table.set(r.category, t);
	}
	const states = [...new Set(rows.map((r) => r.state))].sort();
	const lines = ["| category | " + states.join(" | ") + " |", "|---|" + states.map(() => "---|").join("")];
	for (const [cat, t] of [...table].sort()) lines.push("| " + cat + " | " + states.map((s) => (t[s] ? t[s].n + " (" + gb(t[s].bytes) + ")" : "")).join(" | ") + " |");
	const totals = states.map((s) => {
		const sel = rows.filter((r) => r.state === s);
		return s + ": " + sel.length + " (" + gb(sel.reduce((a, r) => a + r.size, 0)) + ")";
	});
	const conflicts = rows.filter((r) => r.state === "conflict");
	const out = [(COPY ? "Copy" : "Dry run") + " of the bucket root to R2", "", ...lines, "", "Totals: " + totals.join(", ")];
	if (conflicts.length) out.push("", "Conflicts (R2 holds other bytes under a read key; not overwritten):", ...conflicts.slice(0, 200).map((r) => "- " + r.key + " (" + r.size + ") vs " + r.foundAt + " (" + r.found.size + ")"));
	console.log(out.join("\n"));
	if (!COPY) console.log("\nWould copy:\n" + rows.filter((r) => r.state === "copy").slice(0, 50).map((r) => "  " + r.key + " -> " + r.destKey + " (" + r.size + ")").join("\n") + (rows.filter((r) => r.state === "copy").length > 50 ? "\n  ... (full list in COPY_REPORT)" : ""));
	if (env("GITHUB_STEP_SUMMARY")) appendFileSync(env("GITHUB_STEP_SUMMARY"), out.join("\n") + "\n");
	if (env("COPY_REPORT")) writeFileSync(env("COPY_REPORT"), JSON.stringify(rows.map(({ key, destKey, size, state, foundAt, error, source }) => ({ key, destKey, size, state, foundAt, error, source })), null, 1));
	if (errors) process.exitCode = 1;
}

if (process.argv[1]?.endsWith("copy-root-to-r2.mjs")) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
