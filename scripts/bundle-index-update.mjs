#!/usr/bin/env node
// Updates the frozen OSGi bundle lookup index (bundles/index.json in the R2 bucket lucee-artifacts) that the
// Cloudflare update worker reads for /rest/update/provider/download/<bundle>/<version>/.
//
// The index format and the update rules are described in scripts/bundle-index/FORMAT.md (section 7). Whenever a
// bundle jar or an extension .lex is published, this script adds the (Bundle-SymbolicName, Bundle-Version) pairs
// that are new, so the worker finds them without asking Cloud Run.
//
// Inputs (any combination):
//   --jar <https URL | file | org.lucee:artifactId:version>   a published bundle jar (repeatable, or comma separated)
//   --lex <https URL | file | org.lucee:artifactId:version>   a published extension .lex, full, not -lite (repeatable)
//   --batch-url <https URL>    a batch list of the "Upload Maven jar" workflow: CSV artifactId,version,jar_url[,pom_url]
//                              or a JSON array of { artifactId, version, jar_url }
//   --batch-file <file>        the same list from a file
//   --promote-pending          FORMAT.md section 7 step 3: pending-upload entries whose target jar is published now
//                              become resolved when the published sha1 equals the entry's sha1
//
// Index location:
//   --index-file <file>        work on a local file instead of R2 (tests, offline dry runs); written unless --dry-run
//   --out <file>               also write the resulting index to this file
//   --seed-file <file>         seed used when R2 has no index yet (default scripts/bundle-index/bundle-index.seed.json,
//                              the Central-all variant approved on 2026-12-21)
//   --no-seed                  fail instead of seeding when R2 has no index
//   R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PREFIX (optional), BUNDLE_INDEX_KEY (default bundles/index.json)
//   Without R2 credentials the R2 index is only read through its public URL (INDEX_PUBLIC_URL, default
//   https://maven.lucee-services.com/<key>) and nothing is written; that needs --dry-run.
//
// Other options:
//   --dry-run                  compute and report, write nothing (neither the index nor missing bundle jars)
//   --no-publish-missing       do not upload a bundle jar that is only inside a .lex; such a bundle is reported and
//                              left out of the index (unknown, so the worker asks the legacy provider)
//   --verify-resolved          also download every already resolved entry of the inputs and report sha1 differences
//   --allow-seed-decision-mismatch  accept an existing index that keeps the 24 Central-identical bundles as 404
//
// Never overwrites a published jar. An existing "resolved" entry is never changed. Writes use If-Match on the ETag
// (If-None-Match: * when the index is created), and a lost race is retried from reading the index again.

import { createHash, createHmac } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipEntries, zipRead, bundleOfJar, bundleKey, pomFor, dirPrefix } from "./publish-lex-bundles-to-r2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SEED = join(HERE, "bundle-index", "bundle-index.seed.json");
export const DEFAULT_MAPPINGS = join(HERE, "bundle-index", "mavenMappings.json");
export const DEFAULT_INDEX_KEY = "bundles/index.json";
export const LUCEE_REPO = "https://maven.lucee-services.com";
const CENTRAL = "https://repo1.maven.org/maven2";
const GITHUB_MVN = "https://raw.githubusercontent.com/lucee/mvn/master/releases";
const USER_AGENT = "lucee-bundle-index-update";
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;

export const sha1 = (buf) => createHash("sha1").update(buf).digest("hex");

// ---------------------------------------------------------------- http

async function httpFetch(url, opts = {}, { timeoutMs = 60000, tries = 3 } = {}) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			const res = await fetch(url, { ...opts, headers: { "user-agent": USER_AGENT, ...(opts.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
			if (res.status >= 500 && i < tries - 1) last = new Error(`HTTP ${res.status}`);
			else return res;
		} catch (e) {
			last = e;
		}
		await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
	}
	throw new Error(`${opts.method ?? "GET"} ${url} failed: ${last?.message ?? last}`);
}

/** GET a public URL: { status, body } (body null unless 200). */
export async function fetchPublic(url) {
	if (url.includes("?")) throw new Error(`refusing a URL with a query string: ${url.split("?")[0]}`);
	const res = await httpFetch(url, { redirect: "follow" }, { timeoutMs: 300000 });
	if (res.status === 404) return { status: 404, body: null };
	if (!res.ok) throw new Error(`GET ${url} HTTP ${res.status}`);
	return { status: 200, body: Buffer.from(await res.arrayBuffer()) };
}

// ---------------------------------------------------------------- R2 (S3 API, SigV4, no SDK), same signing as extension-bundles-to-r2.mjs

export function r2Config(env) {
	const g = (k) => (env[k] ?? "").trim();
	if (!g("R2_ENDPOINT") || !g("R2_BUCKET")) return null;
	if (!g("R2_ACCESS_KEY_ID") || !g("R2_SECRET_ACCESS_KEY")) return null;
	return {
		endpoint: g("R2_ENDPOINT").replace(/\/+$/, ""), bucket: g("R2_BUCKET"),
		accessKeyId: g("R2_ACCESS_KEY_ID"), secretAccessKey: g("R2_SECRET_ACCESS_KEY"), prefix: dirPrefix(g("R2_PREFIX"))
	};
}

const uriEncode = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signedRequest(cfg, method, key, { body, headers = {} } = {}, date = new Date()) {
	const path = `/${cfg.bucket}/${key.split("/").map(uriEncode).join("/")}`;
	const host = new URL(cfg.endpoint).host;
	const amz = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const day = amz.slice(0, 8);
	const bodyHash = createHash("sha256").update(body ?? "").digest("hex");
	const h = { host, "x-amz-date": amz, "x-amz-content-sha256": bodyHash };
	for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v);
	const names = Object.keys(h).sort();
	const canonical = [method, path, "", names.map((n) => `${n}:${h[n].trim()}\n`).join(""), names.join(";"), bodyHash].join("\n");
	const scope = `${day}/auto/s3/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", amz, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
	let k = createHmac("sha256", `AWS4${cfg.secretAccessKey}`).update(day).digest();
	for (const part of ["auto", "s3", "aws4_request"]) k = createHmac("sha256", k).update(part).digest();
	const signature = createHmac("sha256", k).update(toSign).digest("hex");
	h.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
	delete h.host;
	return { url: cfg.endpoint + path, init: { method, headers: h, body } };
}

async function r2Send(cfg, method, key, opts) {
	const { url, init } = signedRequest(cfg, method, key, opts);
	return httpFetch(url, init, { timeoutMs: 300000 });
}

// ---------------------------------------------------------------- index stores

/** The strong form of an ETag: a weak tag W/"x" becomes "x" (same value, If-Match needs the strong form). */
export function strongEtag(etag) {
	if (!etag) return null;
	const e = etag.trim().replace(/^W\//, "");
	return e.startsWith('"') ? e : '"' + e + '"';
}

/** The index in R2: read with its ETag, written with If-Match (or If-None-Match: * when created). */
export class R2Store {
	constructor(cfg, key) { this.cfg = cfg; this.key = cfg.prefix + key; this.name = `R2 ${cfg.bucket}/${this.key}`; this.writable = true; }
	async read() {
		// Ask for the stored bytes: when the client accepts gzip, Cloudflare may compress the response and return a
		// weak ETag (W/"..."). If-Match uses strong comparison, so a weak ETag never matches and every write of an
		// existing index fails with 412, which looked like "changed by another run".
		const res = await r2Send(this.cfg, "GET", this.key, { headers: { "accept-encoding": "identity" } });
		if (res.status === 404) return { text: null, etag: null };
		if (!res.ok) throw new Error(`R2 GET ${this.key} HTTP ${res.status}`);
		const etag = strongEtag(res.headers.get("etag"));
		if (!etag) throw new Error(`R2 GET ${this.key} returned no ETag, cannot write the index safely`);
		return { text: await res.text(), etag };
	}
	async write(text, etag) {
		const headers = { "content-type": "application/json" };
		if (etag) headers["if-match"] = etag; else headers["if-none-match"] = "*";
		const res = await r2Send(this.cfg, "PUT", this.key, { body: Buffer.from(text), headers });
		if (res.status === 412 || res.status === 409) return false;
		if (!res.ok) throw new Error(`R2 PUT ${this.key} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
		return true;
	}
	async has(mavenPath) {
		const res = await r2Send(this.cfg, "HEAD", this.cfg.prefix + mavenPath);
		if (res.status === 404) return false;
		if (res.ok) return true;
		throw new Error(`R2 HEAD ${mavenPath} HTTP ${res.status}`);
	}
	/** Writes objects that are not there yet (If-None-Match: *), never overwrites. */
	async putIfAbsent(objects) {
		let written = 0;
		for (const o of objects) {
			const res = await r2Send(this.cfg, "PUT", this.cfg.prefix + o.key, { body: o.body, headers: { "content-type": o.type, "if-none-match": "*" } });
			if (res.status === 412) continue;
			if (!res.ok) throw new Error(`R2 PUT ${o.key} HTTP ${res.status}`);
			written++;
		}
		return written;
	}
}

/** The index read from a public URL (dry runs without credentials). Read-only. */
export class PublicStore {
	constructor(url) { this.url = url; this.name = url; this.writable = false; }
	async read() {
		const r = await fetchPublic(this.url);
		return { text: r.body ? r.body.toString("utf8") : null, etag: null };
	}
	async write() { throw new Error("read-only store"); }
	async has(mavenPath) { return (await fetchPublic(`${LUCEE_REPO}/${mavenPath}`)).status === 200; }
	async putIfAbsent() { throw new Error("read-only store"); }
}

/** A local file, for tests and offline runs. Bundles "uploaded" from a .lex are kept in memory. */
export class FileStore {
	constructor(file, { publicRepo = true } = {}) { this.file = file; this.name = file; this.writable = true; this.objects = new Map(); this.publicRepo = publicRepo; }
	async read() {
		if (!existsSync(this.file)) return { text: null, etag: null };
		const b = readFileSync(this.file);
		return { text: b.toString("utf8"), etag: sha1(b) };
	}
	async write(text, etag) {
		const cur = existsSync(this.file) ? sha1(readFileSync(this.file)) : null;
		if (cur !== etag) return false;
		writeFileSync(this.file, text);
		return true;
	}
	async has(mavenPath) { return this.objects.has(mavenPath) || (this.publicRepo && (await fetchPublic(`${LUCEE_REPO}/${mavenPath}`)).status === 200); }
	async putIfAbsent(objects) { for (const o of objects) if (!this.objects.has(o.key)) this.objects.set(o.key, o.body); return objects.length; }
}

// ---------------------------------------------------------------- inputs

/** "org.lucee:artifactId:version" -> URL below maven.lucee-services.com, otherwise the input as is. */
export function inputUrl(input, ext) {
	const s = String(input ?? "").trim();
	const m = s.match(/^org\.lucee:([^:]+):([^:]+)$/);
	if (m) {
		if (!SAFE_NAME.test(m[1]) || !SAFE_VERSION.test(m[2])) throw new Error(`[${s}] has characters that cannot be in a Maven path`);
		return `${LUCEE_REPO}/org/lucee/${m[1]}/${m[2]}/${m[1]}-${m[2]}.${ext}`;
	}
	if (/^[a-z]+:\/\//i.test(s) && !/^https:\/\//i.test(s)) throw new Error(`only https URLs are allowed, got [${s}]`);
	return s;
}

export async function readInput(input, ext) {
	const u = inputUrl(input, ext);
	if (/^https:\/\//i.test(u)) {
		const r = await fetchPublic(u);
		if (r.status === 404) throw new Error(`${u} does not exist (HTTP 404)`);
		return { source: u, url: u, body: r.body };
	}
	return { source: u, url: null, body: readFileSync(u) };
}

function csvFields(line) {
	const out = [];
	let cur = "", quoted = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (quoted) {
			if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
			else if (ch === '"') quoted = false;
			else cur += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ",") { out.push(cur); cur = ""; }
		else cur += ch;
	}
	out.push(cur);
	return out.map((s) => s.trim());
}

/** The batch list format of lucee/Lucee upload-maven-jar (CSV or JSON array). */
export function parseBatch(text) {
	const t = text.replace(/^\uFEFF/, "").trim();
	if (!t) throw new Error("the batch list is empty");
	const entries = [];
	if (t.startsWith("[")) {
		const arr = JSON.parse(t);
		if (!Array.isArray(arr)) throw new Error("the batch list has to be a JSON array");
		arr.forEach((e, i) => entries.push({ line: i + 1, artifactId: String(e.artifactId ?? e.artifact_id ?? "").trim(), version: String(e.version ?? "").trim() }));
	} else {
		t.split(/\r?\n/).forEach((raw, i) => {
			const line = raw.trim();
			if (!line || line.startsWith("#")) return;
			const f = csvFields(line);
			if (!entries.length && /^(artifact_?id)$/i.test(f[0])) return;
			if (f.length < 3 || f.length > 4) throw new Error(`batch line ${i + 1} has ${f.length} fields, expected artifactId,version,jar_url[,pom_url]`);
			entries.push({ line: i + 1, artifactId: f[0], version: f[1] });
		});
	}
	return entries;
}

/** Every OSGi bundle in a .lex: jars/*.jar (classic layout) and maven/**.jar (Maven layout), plain jars skipped. */
export function bundlesOfLexAll(lexBuf) {
	const out = [];
	for (const e of zipEntries(lexBuf)) {
		if (!/^(jars\/[^/]+|maven\/.+)\.jar$/i.test(e.name)) continue;
		let data, b;
		try {
			data = zipRead(lexBuf, e);
			b = bundleOfJar(data);
		} catch {
			b = undefined;
		}
		if (b) out.push({ path: e.name, name: b.name, version: b.version, data });
	}
	return out;
}

// ---------------------------------------------------------------- schema

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const SHA1 = /^[0-9a-f]{40}$/;

/** Throws when the index does not follow FORMAT.md. Returns a list of warnings. */
export function validateIndex(idx) {
	const errors = [], warnings = [];
	if (!isObj(idx)) throw new Error("the index is not a JSON object");
	if (idx.format !== "lucee-bundle-index") errors.push(`format is [${idx.format}], expected lucee-bundle-index`);
	if (idx.formatVersion !== 1) errors.push(`formatVersion is [${idx.formatVersion}], expected 1`);
	for (const k of ["bundles", "notFound", "aliases"]) if (!isObj(idx[k])) errors.push(`${k} is missing or not an object`);
	if (errors.length) throw new Error(`invalid bundle index: ${errors.join("; ")}`);
	const seen = new Map();
	for (const top of ["bundles", "notFound"]) {
		for (const [n, vs] of Object.entries(idx[top])) {
			if (!isObj(vs)) { errors.push(`${top}[${n}] is not an object`); continue; }
			if (!SAFE_NAME.test(n)) warnings.push(`${top}[${n}]: unusual bundle name`);
			const prev = seen.get(n.toLowerCase());
			if (prev && prev !== n) warnings.push(`bundle name [${n}] differs only in case from [${prev}]`);
			seen.set(n.toLowerCase(), n);
			for (const [v, e] of Object.entries(vs)) {
				const at = `${top}[${n}][${v}]`;
				if (!isObj(e)) { errors.push(`${at} is not an object`); continue; }
				if (top === "notFound") continue;
				if (e.status === "resolved") {
					if (typeof e.url !== "string" || !/^https:\/\//.test(e.url)) errors.push(`${at}: resolved without an https url`);
					else if (e.url.includes("?")) errors.push(`${at}: url has a query string`);
					if (e.sha1 != null && !SHA1.test(e.sha1)) errors.push(`${at}: sha1 [${e.sha1}] is not 40 hex characters`);
				} else if (e.status === "pending-upload") {
					if (typeof e.target !== "string" || !/^https:\/\//.test(e.target)) errors.push(`${at}: pending-upload without a target`);
				} else errors.push(`${at}: unknown status [${e.status}]`);
			}
		}
	}
	// a pair is either a hit or a known miss, never both
	for (const [n, vs] of Object.entries(idx.notFound)) {
		const b = findName(idx.bundles, n);
		if (!b) continue;
		for (const v of Object.keys(vs)) if (Object.hasOwn(idx.bundles[b], v)) warnings.push(`[${n}][${v}] is in bundles and in notFound`);
	}
	if (errors.length) throw new Error(`invalid bundle index: ${errors.slice(0, 20).join("; ")}${errors.length > 20 ? ` (+${errors.length - 20} more)` : ""}`);
	return warnings;
}

/** The key of a bundle name in a bundles/notFound map, case-insensitive, or undefined. */
export function findName(map, name) {
	if (Object.hasOwn(map, name)) return name;
	const l = name.toLowerCase();
	return Object.keys(map).find((k) => k.toLowerCase() === l);
}

export function countIndex(idx) {
	const c = { resolved: 0, pending: 0, notFound: 0 };
	for (const vs of Object.values(idx.bundles)) for (const e of Object.values(vs)) {
		if (e.status === "resolved") c.resolved++;
		else if (e.status === "pending-upload") c.pending++;
	}
	for (const vs of Object.values(idx.notFound)) c.notFound += Object.keys(vs).length;
	return c;
}

export function serializeIndex(idx) {
	return JSON.stringify(idx, null, 1) + "\n";
}

export function zurichStamp(d = new Date()) {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} (Europe/Zurich)`;
}

// ---------------------------------------------------------------- where the provider would find a bundle

function luceeBundlePath(n, v) { return `org/lucee/${n}/${v}/${n}-${v}.jar`; }

/** The raw search paths of MavenMatcher.rawSearchPaths, relative, in the same order. */
export function rawSearchPaths(n, v, mappings) {
	const uris = [];
	const mvn = mappings[n];
	if (mvn) {
		uris.push(`${mvn.group.replaceAll(".", "/")}/${mvn.artifact}/${v}/${mvn.artifact}-${v}.jar`);
		for (const alt of mvn.alt ?? []) uris.push(`${alt.group.replaceAll(".", "/")}/${alt.artifact}/${v}/${alt.artifact}-${v}.jar`);
		if (!n.startsWith("org.lucee.") && mvn.group !== "org.lucee") uris.push(luceeBundlePath(n, v));
		return uris;
	}
	uris.push(`${n.replaceAll(".", "/")}/${v}/${n.split(".").pop()}-${v}.jar`);
	if (!n.includes(".")) uris.push(`${n}/${n}/${v}/${n}-${v}.jar`);
	if (!n.startsWith("org.lucee.")) uris.push(luceeBundlePath(n, v));
	if (n.startsWith("org.lucee.")) {
		const art1 = n.slice(10);
		const art2 = art1.replaceAll(".", "-");
		for (const art of art2 === art1 ? [art2] : [art2, art1]) uris.push(`org/lucee/${art}/${v}/${art}-${v}.jar`);
		uris.push(luceeBundlePath(n, v));
	}
	return uris;
}

function sourceOf(url) {
	if (url.startsWith(LUCEE_REPO)) return "lucee-services";
	if (url.startsWith(CENTRAL)) return "maven-central";
	if (url.startsWith(GITHUB_MVN)) return "lucee-mvn-github";
	return "other";
}

/**
 * Finds the jar the provider's Maven steps would redirect to, for a bundle published now.
 * published: the URL the input itself was published at (a --jar), tried first.
 * Returns { url, body, source } or null.
 */
export async function locateBundle(n, v, { mappings, published = null, maven = null, fetchUrl = fetchPublic }) {
	const tried = new Set();
	const tryUrl = async (url, source) => {
		if (tried.has(url)) return null;
		tried.add(url);
		const r = await fetchUrl(url);
		return r.status === 200 ? { url, body: r.body, source: source ?? sourceOf(url) } : null;
	};
	// the simple step: a mapped name is matched on Maven Central metadata, exactly or without a trailing .0
	const mvn = mappings[n];
	if (mvn && !published) {
		const base = `${CENTRAL}/${mvn.group.replaceAll(".", "/")}/${mvn.artifact}/`;
		const meta = await fetchUrl(`${base}maven-metadata.xml`);
		if (meta.status === 200) {
			const versions = [...meta.body.toString("utf8").matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1].trim());
			const mv = versions.includes(v) ? v : v.endsWith(".0") && versions.includes(v.slice(0, -2)) ? v.slice(0, -2) : null;
			if (mv) {
				const hit = await tryUrl(`${base}${mv}/${mvn.artifact}-${mv}.jar`, "maven-central");
				if (hit) return hit;
			}
		}
	}
	if (published) {
		const hit = await tryUrl(published);
		if (hit) return hit;
	}
	// a jar packed in a Maven layout .lex is published under its own Maven coordinates
	if (maven) {
		const p = `${maven.groupId.replaceAll(".", "/")}/${maven.artifactId}/${maven.version}/${maven.artifactId}-${maven.version}.jar`;
		for (const repo of maven.groupId === "org.lucee" ? [LUCEE_REPO, CENTRAL] : [CENTRAL, LUCEE_REPO]) {
			const hit = await tryUrl(`${repo}/${p}`);
			if (hit) return hit;
		}
	}
	const paths = rawSearchPaths(n, v, mappings);
	for (const repo of [CENTRAL, GITHUB_MVN, LUCEE_REPO]) {
		for (const p of paths) {
			const hit = await tryUrl(`${repo}/${p}`);
			if (hit) return hit;
		}
	}
	return null;
}

/** Maven coordinates of a maven/<g>/<a>/<v>/<a>-<v>.jar path inside a .lex. */
export function mavenCoordsOfPath(path) {
	const m = path.match(/^maven\/(.+)\/([^/]+)\/([^/]+)\/[^/]+\.jar$/i);
	if (!m) return null;
	return { groupId: m[1].replaceAll("/", "."), artifactId: m[2], version: m[3] };
}

// ---------------------------------------------------------------- merge (FORMAT.md section 7)

function getEntry(idx, n, v) {
	const k = findName(idx.bundles, n);
	return k && Object.hasOwn(idx.bundles[k], v) ? { name: k, entry: idx.bundles[k][v] } : null;
}

function removeNotFound(idx, n, v) {
	let removed = false;
	for (const k of Object.keys(idx.notFound)) {
		if (k.toLowerCase() !== n.toLowerCase()) continue;
		if (Object.hasOwn(idx.notFound[k], v)) { delete idx.notFound[k][v]; removed = true; }
		if (!Object.keys(idx.notFound[k]).length) delete idx.notFound[k];
	}
	return removed;
}

/**
 * Adds or updates one (name, version). cand: { url, sha1, size, source }. publishedSha1: sha1 of the jar the
 * release published (to detect different bytes). Returns { action, detail }.
 */
export function mergeEntry(idx, n, v, cand, { publishedSha1 = null } = {}) {
	if (v.toLowerCase() === "latest") return { action: "skipped", detail: "version latest is computed, not published" };
	const cur = getEntry(idx, n, v);
	if (cur && cur.entry.status === "resolved") {
		const differs = publishedSha1 && cur.entry.sha1 && cur.entry.sha1 !== publishedSha1;
		return { action: "kept", detail: `already resolved -> ${cur.entry.url}${differs ? ` (note: the published jar has sha1 ${publishedSha1}, the index keeps ${cur.entry.sha1})` : ""}`, differs: !!differs };
	}
	if (cur && cur.entry.status === "pending-upload") {
		const p = cur.entry;
		if (p.sha1 && p.sha1 !== cand.sha1) {
			return { action: "pending-differs", detail: `pending jar has sha1 ${p.sha1}, the published jar ${cand.url} has ${cand.sha1}; kept pending` };
		}
	}
	const name = cur?.name ?? findName(idx.bundles, n) ?? n;
	idx.bundles[name] ??= {};
	const entry = { status: "resolved", url: cand.url, sha1: cand.sha1, size: cand.size, source: cand.source };
	if (cur) {
		entry.liveStatus = cur.entry.liveStatus;
		entry.previousStatus = cur.entry.status;
	}
	idx.bundles[name][v] = entry;
	const wasMissing = removeNotFound(idx, n, v);
	return { action: cur ? "resolved-pending" : wasMissing ? "added-was-notFound" : "added", detail: `-> ${cand.url}` };
}

// ---------------------------------------------------------------- latest

function xmlTag(xml, tag) {
	const m = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
	return m ? m[1].trim() : "";
}

/**
 * The version "latest" resolves to, as the provider does: a mapped name takes <latest> of its Maven Central
 * metadata; any other name takes <release> or <latest> of org/lucee/<name>/maven-metadata.xml on maven.lucee-services.com.
 */
export async function latestVersion(n, mappings, fetchUrl = fetchPublic) {
	const mvn = mappings[n];
	if (mvn) {
		const r = await fetchUrl(`${CENTRAL}/${mvn.group.replaceAll(".", "/")}/${mvn.artifact}/maven-metadata.xml`);
		return r.status === 200 ? xmlTag(r.body.toString("utf8"), "latest") : "";
	}
	const r = await fetchUrl(`${LUCEE_REPO}/org/lucee/${n}/maven-metadata.xml`);
	if (r.status !== 200) return "";
	const xml = r.body.toString("utf8");
	return xmlTag(xml, "release") || xmlTag(xml, "latest");
}

/** Refreshes bundles[n]["latest"] when that entry exists. */
export async function refreshLatest(idx, n, ctx) {
	const k = findName(idx.bundles, n);
	const cur = k ? idx.bundles[k]["latest"] : undefined;
	if (!cur) return null;
	const lv = await latestVersion(k, ctx.mappings, ctx.fetchUrl);
	if (!lv) return { action: "latest-unchanged", detail: `could not read the latest version of ${k}, kept ${cur.url}` };
	const known = idx.bundles[k][lv];
	let cand = null;
	if (known && known.status === "resolved") cand = { url: known.url, sha1: known.sha1, size: known.size, source: known.source };
	else {
		const hit = await locateBundle(k, lv, ctx);
		if (hit) cand = { url: hit.url, sha1: sha1(hit.body), size: hit.body.length, source: hit.source };
	}
	if (!cand) return { action: "latest-unchanged", detail: `latest of ${k} is ${lv}, but no jar was found for it; kept ${cur.url}` };
	if (cand.url === cur.url && cand.sha1 === cur.sha1) return { action: "latest-unchanged", detail: `latest of ${k} is still ${lv}` };
	idx.bundles[k]["latest"] = { ...cur, status: "resolved", url: cand.url, sha1: cand.sha1, size: cand.size, source: cand.source, latestVersion: lv };
	return { action: "latest-updated", detail: `latest of ${k} is now ${lv} -> ${cand.url}` };
}

// ---------------------------------------------------------------- pending promotion (FORMAT.md section 7 step 3)

export async function promotePending(idx, { fetchUrl = fetchPublic, store = null, log = () => {} } = {}) {
	const rows = [];
	const todo = [];
	for (const [n, vs] of Object.entries(idx.bundles)) for (const [v, e] of Object.entries(vs)) if (e.status === "pending-upload") todo.push([n, v, e]);
	let i = 0;
	const worker = async () => {
		while (i < todo.length) {
			const [n, v, e] = todo[i++];
			const path = e.target.startsWith(LUCEE_REPO + "/") ? e.target.slice(LUCEE_REPO.length + 1) : null;
			let body = null;
			if (store && path && !(await store.has(path))) { rows.push({ n, v, action: "still-pending", detail: "target not published" }); continue; }
			const r = await fetchUrl(e.target);
			if (r.status !== 200) { rows.push({ n, v, action: "still-pending", detail: `target HTTP ${r.status}` }); continue; }
			body = r.body;
			const s = sha1(body);
			if (e.sha1 && e.sha1 !== s) { rows.push({ n, v, action: "pending-differs", detail: `target sha1 ${s}, served sha1 ${e.sha1}; kept pending` }); continue; }
			idx.bundles[n][v] = { ...e, status: "resolved", url: e.target, sha1: s, size: body.length, source: "lucee-services-upload" };
			rows.push({ n, v, action: "promoted", detail: `-> ${e.target}` });
		}
	};
	await Promise.all(Array.from({ length: 8 }, worker));
	log(`pending entries: ${todo.length}, promoted ${rows.filter((r) => r.action === "promoted").length}`);
	return rows.sort((a, b) => a.n.localeCompare(b.n) || a.v.localeCompare(b.v));
}

// ---------------------------------------------------------------- collecting the bundles of the inputs

/** [{ name, version, data, origin, published, maven }] of all inputs. */
export async function collectBundles(opts, log) {
	const missing = (what, e) => {
		// a dry run of an upload does not publish, so a missing input is only reported then
		if (opts.dryRun && /HTTP 404/.test(e.message)) { log(`${what}: not published (HTTP 404), skipped in this dry run`, "WARN"); return; }
		problems.push(`${what}: ${e.message}`);
	};
	const out = [], problems = [];
	const jars = [...opts.jars];
	for (const b of opts.batches) {
		let text;
		if (/^https:\/\//i.test(b)) {
			const r = await fetchPublic(b);
			if (r.status !== 200) throw new Error(`batch list ${b} HTTP ${r.status}`);
			text = r.body.toString("utf8");
		} else text = readFileSync(b, "utf8");
		for (const e of parseBatch(text)) {
			if (!SAFE_NAME.test(e.artifactId) || !SAFE_VERSION.test(e.version)) { problems.push(`batch line ${e.line}: [${e.artifactId}:${e.version}] is not a valid coordinate`); continue; }
			jars.push(`org.lucee:${e.artifactId}:${e.version}`);
		}
	}
	for (const j of jars) {
		try {
			const f = await readInput(j, "jar");
			const b = bundleOfJar(f.body);
			if (!b) { log(`${f.source}: not an OSGi bundle (no Bundle-SymbolicName), skipped`); continue; }
			out.push({ name: b.name, version: b.version, data: f.body, origin: f.source, published: f.url, maven: null });
		} catch (e) {
			missing(j, e);
		}
	}
	for (const l of opts.lexes) {
		try {
			const f = await readInput(l, "lex");
			if (/-lite\.lex$/i.test(f.source)) log(`${f.source}: a lite .lex does not contain the jars, use the full .lex`, "WARN");
			const bs = bundlesOfLexAll(f.body);
			log(`${f.source}: ${bs.length} OSGi bundles`);
			for (const b of bs) out.push({ name: b.name, version: b.version, data: b.data, origin: `${f.source}!/${b.path}`, published: null, maven: mavenCoordsOfPath(b.path) });
		} catch (e) {
			missing(l, e);
		}
	}
	// one entry per pair; the first one wins
	const seen = new Map();
	for (const b of out) {
		const k = `${b.name.toLowerCase()}@${b.version}`;
		if (!seen.has(k)) seen.set(k, b);
	}
	return { bundles: [...seen.values()], problems };
}

/** The objects of a bundle jar published as org.lucee:<BSN>:<BV>, like extension-bundles-to-r2. */
export function jarObjects(name, version, jar) {
	const jarKey = bundleKey(name, version, "jar");
	if (!jarKey) return null;
	const base = jarKey.slice(0, -".jar".length);
	const pom = Buffer.from(pomFor(name, version));
	const objects = [];
	for (const [ext, body, type] of [["jar", jar, "application/java-archive"], ["pom", pom, "application/xml"]]) {
		objects.push({ key: `${base}.${ext}`, body, type });
		objects.push({ key: `${base}.${ext}.sha1`, body: Buffer.from(sha1(body)), type: "text/plain" });
		objects.push({ key: `${base}.${ext}.md5`, body: Buffer.from(createHash("md5").update(body).digest("hex")), type: "text/plain" });
	}
	return objects;
}

// ---------------------------------------------------------------- run

export function parseArgs(argv) {
	const o = { jars: [], lexes: [], batches: [], dryRun: false, promotePending: false, publishMissing: true, verifyResolved: false, seed: true, allowDecisionMismatch: false };
	const list = (s) => String(s).split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
		if (a === "--jar") o.jars.push(...list(next()));
		else if (a === "--lex") o.lexes.push(...list(next()));
		else if (a === "--batch-url" || a === "--batch-file") o.batches.push(...list(next()));
		else if (a === "--index-file") o.indexFile = next();
		else if (a === "--out") o.out = next();
		else if (a === "--seed-file") o.seedFile = next();
		else if (a === "--no-seed") o.seed = false;
		else if (a === "--dry-run") o.dryRun = true;
		else if (a === "--promote-pending") o.promotePending = true;
		else if (a === "--no-publish-missing") o.publishMissing = false;
		else if (a === "--verify-resolved") o.verifyResolved = true;
		else if (a === "--allow-seed-decision-mismatch") o.allowDecisionMismatch = true;
		else throw new Error(`unknown argument ${a}`);
	}
	return o;
}

function openStore(opts, env) {
	if (opts.indexFile) return new FileStore(opts.indexFile);
	const key = (env.BUNDLE_INDEX_KEY ?? "").trim() || DEFAULT_INDEX_KEY;
	const cfg = r2Config(env);
	if (cfg) return new R2Store(cfg, key);
	if (!opts.dryRun) throw new Error("R2 credentials missing (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY); use --dry-run to only read the public index, or --index-file");
	const prefix = dirPrefix(env.R2_PREFIX ?? "");
	return new PublicStore((env.INDEX_PUBLIC_URL ?? "").trim() || `${LUCEE_REPO}/${prefix}${key}`);
}

/** One read-merge-write pass. Returns { changed, rows, seeded, written }. */
async function pass(opts, store, ctx, log) {
	const { text, etag } = await store.read();
	let idx, seeded = false;
	if (text === null) {
		if (!opts.seed) throw new Error(`${store.name} does not exist and --no-seed was given`);
		idx = JSON.parse(readFileSync(opts.seedFile ?? DEFAULT_SEED, "utf8"));
		seeded = true;
		log(`${store.name} does not exist, seeding from ${opts.seedFile ?? DEFAULT_SEED}`);
	} else idx = JSON.parse(text);
	for (const w of validateIndex(idx)) log(`index warning: ${w}`, "WARN");
	if (idx.decisions?.centralIdenticalLive404 !== "central") {
		const msg = `${store.name} has decisions.centralIdenticalLive404 = ${JSON.stringify(idx.decisions?.centralIdenticalLive404)}, the approved seed uses "central"`;
		if (!opts.allowDecisionMismatch) throw new Error(`${msg} (--allow-seed-decision-mismatch to continue)`);
		log(msg, "WARN");
	}
	const before = serializeIndex(idx);
	// existing indexes are not re-seeded: add the Hibernate aliases there too
	if (isObj(idx.aliases)) {
		for (const [name, alias] of [
			["hibernate.extension", "org.lucee.hibernate.extension"],
			["org.lucee.hibernate.extension", "hibernate.extension"]
		]) {
			const key = findName(idx.aliases, name) ?? name;
			const list = idx.aliases[key];
			if (list === undefined) idx.aliases[key] = [alias];
			else if (Array.isArray(list) && !list.some((a) => String(a).toLowerCase() === alias)) list.push(alias);
		}
	}
	const rows = [];
	const touched = new Set();

	for (const b of ctx.bundles) {
		const row = { name: b.name, version: b.version, origin: b.origin };
		rows.push(row);
		if (!SAFE_NAME.test(b.name) || !SAFE_VERSION.test(b.version)) { Object.assign(row, { action: "skipped", detail: "name or version not usable in a Maven path" }); continue; }
		touched.add(b.name);
		const publishedSha1 = sha1(b.data);
		const cur = getEntry(idx, b.name, b.version);
		if (cur && cur.entry.status === "resolved" && !opts.verifyResolved) {
			Object.assign(row, mergeEntry(idx, b.name, b.version, null, { publishedSha1: null }));
			continue;
		}
		let hit;
		try {
			hit = await locateBundle(b.name, b.version, { ...ctx, published: b.published, maven: b.maven });
		} catch (e) {
			Object.assign(row, { action: "failed", detail: e.message });
			continue;
		}
		if (!hit && b.published) {
			// a local file or a jar URL that is not a public Maven path: use the input itself only if it is public
		}
		if (!hit) {
			const objects = jarObjects(b.name, b.version, b.data);
			if (!objects) { Object.assign(row, { action: "skipped", detail: "name or version not usable in a Maven path" }); continue; }
			const target = `${LUCEE_REPO}/${objects[0].key}`;
			if (!opts.publishMissing) { Object.assign(row, { action: "no-public-jar", detail: `not on a public Maven path; would be published as ${target}` }); continue; }
			if (opts.dryRun || !store.writable) {
				Object.assign(row, { action: "would-publish", detail: `${objects[0].key} (+ pom, checksums), sha1 ${publishedSha1}` });
				hit = { url: target, body: b.data, source: "lucee-services-upload" };
			} else {
				try {
					if (await store.has(objects[0].key)) hit = null;
					else await store.putIfAbsent(objects);
					hit = { url: target, body: b.data, source: "lucee-services-upload" };
					row.publishedJar = objects[0].key;
				} catch (e) {
					Object.assign(row, { action: "failed", detail: `publishing ${objects[0].key}: ${e.message}` });
					continue;
				}
			}
		}
		if (cur && cur.entry.status === "resolved") {
			const served = sha1(hit.body);
			Object.assign(row, { action: "kept", detail: `already resolved -> ${cur.entry.url}${cur.entry.sha1 && cur.entry.sha1 !== served ? ` (note: ${hit.url} has sha1 ${served}, the index has ${cur.entry.sha1})` : ""}` });
			continue;
		}
		const cand = { url: hit.url, sha1: sha1(hit.body), size: hit.body.length, source: hit.source };
		Object.assign(row, mergeEntry(idx, b.name, b.version, cand, { publishedSha1 }));
		if (row.publishedJar) row.detail += ` (published ${row.publishedJar})`;
	}

	for (const n of touched) {
		const r = await refreshLatest(idx, n, ctx);
		if (r) rows.push({ name: n, version: "latest", origin: "", ...r });
	}

	if (opts.promotePending) {
		for (const r of await promotePending(idx, { store: store instanceof PublicStore ? null : store, log })) rows.push({ name: r.n, version: r.v, origin: "pending", action: r.action, detail: r.detail });
	}

	const changed = seeded || serializeIndex({ ...idx, generated: "" }) !== serializeIndex({ ...JSON.parse(before), generated: "" });
	if (changed) {
		idx.generated = zurichStamp();
		idx.counts = { ...(idx.counts ?? {}), ...countIndex(idx) };
	}
	for (const w of validateIndex(idx)) log(`index warning after update: ${w}`, "WARN");
	const out = serializeIndex(idx);
	if (opts.out) writeFileSync(opts.out, out);
	let written = false;
	if (changed && !opts.dryRun && store.writable) {
		written = await store.write(out, etag);
		if (!written) return { changed, rows, seeded, written, conflict: true };
	}
	return { changed, rows, seeded, written, conflict: false };
}

export async function run(opts, env = process.env, log = console.log) {
	const mappings = JSON.parse(readFileSync(opts.mappingsFile ?? DEFAULT_MAPPINGS, "utf8"));
	const store = openStore(opts, env);
	log(`index: ${store.name}${opts.dryRun ? " (dry run)" : ""}`);
	const { bundles, problems } = await collectBundles(opts, log);
	log(`${bundles.length} OSGi bundles in the inputs`);
	const ctx = { mappings, bundles };
	let res;
	for (let attempt = 1; ; attempt++) {
		res = await pass(opts, store, ctx, log);
		if (!res.conflict) break;
		if (attempt >= 5) throw new Error(`${store.name} was changed by another run ${attempt} times, giving up`);
		log(`${store.name} was changed by another run, reading it again (attempt ${attempt + 1})`, "WARN");
		await new Promise((r) => setTimeout(r, 1000 * attempt + Math.floor(Math.random() * 2000)));
	}
	const lines = ["| bundle | version | action | detail |", "|---|---|---|---|"];
	for (const r of res.rows) {
		const line = `| ${r.name} | ${r.version} | ${r.action} | ${String(r.detail ?? "").replaceAll("|", "\\|")} |`;
		log(line);
		lines.push(line);
	}
	const summary = {};
	for (const r of res.rows) summary[r.action] = (summary[r.action] ?? 0) + 1;
	const status = !res.changed ? "no change" : opts.dryRun || !store.writable ? "dry run, nothing written" : res.written ? `written to ${store.name}` : "not written";
	log(`${res.seeded ? "seeded; " : ""}${JSON.stringify(summary)}; ${status}`);
	for (const p of problems) log(`input problem: ${p}`, "ERROR");
	if (env.GITHUB_STEP_SUMMARY) {
		appendFileSync(env.GITHUB_STEP_SUMMARY, `### Bundle index update${opts.dryRun ? " (dry run)" : ""}\n\nIndex: ${store.name}${res.seeded ? " (seeded)" : ""}\n\n${lines.join("\n")}\n\n${JSON.stringify(summary)}; ${status}\n${problems.length ? `\nInput problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n` : ""}`);
	}
	const failed = problems.length + res.rows.filter((r) => r.action === "failed").length;
	return { ...res, problems, failed };
}

const isMain = process.argv[1]?.endsWith("bundle-index-update.mjs");
if (isMain) {
	Promise.resolve()
		.then(() => run(parseArgs(process.argv.slice(2))))
		.then((r) => process.exit(r.failed ? 1 : 0))
		.catch((e) => {
			console.error(e instanceof Error ? e.message : e);
			process.exit(1);
		});
}
