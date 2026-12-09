// Where the index files are read from (previous run) and written to.
//   dir   a local folder (tests, local preview, dry runs)
//   r2    the R2 bucket over its S3 API (the workflow)
//   http  read only, a public base URL such as https://download.lucee.org/data/ (dry runs without secrets)
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { signedRequest } from "../../../scripts/extension-bundles-to-r2.mjs";
import { http } from "./http.mjs";

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
function checkKey(key) {
	if (!SAFE_KEY.test(key) || key.includes("..")) throw new Error(`invalid key ${key}`);
	return key;
}

export class DirStore {
	constructor(dir) { this.dir = dir; this.name = "dir"; }
	async get(key) {
		try { return await readFile(join(this.dir, checkKey(key))); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
	}
	async put(key, body) {
		const p = join(this.dir, checkKey(key));
		await mkdir(dirname(p), { recursive: true });
		await writeFile(p, body);
	}
	async list(prefix = "") {
		const out = [];
		const walk = async (rel) => {
			let entries;
			try { entries = await readdir(join(this.dir, rel), { withFileTypes: true }); } catch (e) { if (e.code === "ENOENT") return; throw e; }
			for (const e of entries) {
				const k = rel ? `${rel}/${e.name}` : e.name;
				if (e.isDirectory()) await walk(k); else if (k.startsWith(prefix)) out.push(k);
			}
		};
		await walk("");
		return out.sort();
	}
	async delete(key) {
		await rm(join(this.dir, checkKey(key)), { force: true });
	}
}

export class HttpStore {
	constructor(base) { this.base = base.endsWith("/") ? base : base + "/"; this.name = "http"; }
	async get(key) {
		const res = await http(this.base + checkKey(key));
		if (res.status === 404) { await res.body?.cancel(); return null; }
		if (!res.ok) { await res.body?.cancel(); throw new Error(`GET ${key}: HTTP ${res.status}`); }
		return Buffer.from(await res.arrayBuffer());
	}
	async put() { throw new Error("http store is read only"); }
}

export class R2Store {
	/** cfg: { endpoint, bucket, accessKeyId, secretAccessKey } */
	constructor(cfg) { this.cfg = cfg; this.name = "r2"; }
	async get(key) {
		const { url, init } = signedRequest(this.cfg, "GET", checkKey(key));
		const res = await http(url, init);
		if (res.status === 404) { await res.body?.cancel(); return null; }
		if (!res.ok) { await res.body?.cancel(); throw new Error(`R2 GET ${key}: HTTP ${res.status}`); }
		return Buffer.from(await res.arrayBuffer());
	}
	async put(key, body, type) {
		const { url, init } = signedRequest(this.cfg, "PUT", checkKey(key), {
			body, headers: { "content-type": type, "content-length": body.length }
		});
		const res = await http(url, init, { timeoutMs: 120000 });
		if (!res.ok) throw new Error(`R2 PUT ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
	}
	/** all keys in the bucket (ListObjectsV2, paged) */
	async list(prefix = "") {
		const keys = [];
		let token = "";
		do {
			const { url, init } = signedRequest(this.cfg, "GET", "", { query: { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) } });
			const res = await http(url, init);
			if (!res.ok) throw new Error(`R2 LIST HTTP ${res.status}`);
			const xml = await res.text();
			for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(decodeXml(m[1]));
			token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? (/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "") : "";
		} while (token);
		return keys.sort();
	}
	async delete(key) {
		const { url, init } = signedRequest(this.cfg, "DELETE", checkKey(key));
		const res = await http(url, init);
		if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${key}: HTTP ${res.status}`);
	}
}

const decodeXml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export function r2ConfigFromEnv(env) {
	const g = (k) => (env[k] ?? "").trim();
	const missing = ["R2_ENDPOINT", "DOWNLOAD_R2_BUCKET", "DOWNLOAD_R2_ACCESS_KEY_ID", "DOWNLOAD_R2_SECRET_ACCESS_KEY"].filter((k) => !g(k));
	if (missing.length) throw new Error(`missing ${missing.join(", ")}`);
	return {
		endpoint: g("R2_ENDPOINT").replace(/\/+$/, ""), bucket: g("DOWNLOAD_R2_BUCKET"),
		accessKeyId: g("DOWNLOAD_R2_ACCESS_KEY_ID"), secretAccessKey: g("DOWNLOAD_R2_SECRET_ACCESS_KEY")
	};
}
