#!/usr/bin/env node
// Index generator of download.lucee.org: builds the JSON files the static pages render from and
// writes only the files whose content changed. See apps/download-site/README.md.
//
// Environment:
//   SOURCE     where the previous files are read from: r2 | http:<base url> | dir:<path> | none (default none)
//   TARGET     where changed files are written: r2 | dir:<path> | none (default dir:out)
//   DRY_RUN    "false" to write to TARGET=r2; anything else writes nothing to r2
//   PARTS      comma separated subset of core,extensions,lucli,changelog (default all)
//   R2_ENDPOINT, DOWNLOAD_R2_BUCKET, DOWNLOAD_R2_ACCESS_KEY_ID, DOWNLOAD_R2_SECRET_ACCESS_KEY   for r2
//   GITHUB_STEP_SUMMARY   optional, a summary table is appended
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { buildCore } from "./core.mjs";
import { buildExtensions } from "./extensions.mjs";
import { buildLucli } from "./lucli.mjs";
import { fetchTickets, splitByMinor } from "./changelog.mjs";
import { DirStore, HttpStore, R2Store, r2ConfigFromEnv } from "./store.mjs";
import { stats } from "./http.mjs";
import { planCleanup } from "./cleanup.mjs";

export const ALL_PARTS = ["core", "extensions", "lucli", "changelog"];

export function sha256(buf) {
	return createHash("sha256").update(buf).digest("hex");
}

export function jsonBody(obj) {
	return Buffer.from(JSON.stringify(obj));
}

/** keys whose content differs from the previous manifest */
export function changedKeys(outputs, prevManifest) {
	const changed = [];
	for (const [key, o] of outputs) if ((prevManifest?.files?.[key]) !== sha256(o.body)) changed.push(key);
	return changed.sort();
}

export function makeStore(spec, env, { write = false } = {}) {
	if (!spec || spec === "none") return null;
	if (spec === "r2") return new R2Store(r2ConfigFromEnv(env));
	if (spec.startsWith("dir:")) return new DirStore(spec.slice(4));
	if (spec.startsWith("http:") || spec.startsWith("https:")) {
		if (write) throw new Error("an http store cannot be a target");
		return new HttpStore(spec.startsWith("http:http") ? spec.slice(5) : spec);
	}
	throw new Error(`unknown store ${spec}`);
}

async function readJson(store, key) {
	if (!store) return null;
	const b = await store.get(key);
	return b ? JSON.parse(b.toString("utf8")) : null;
}

export async function run(env = process.env, log = console.log) {
	const dryRun = env.DRY_RUN !== "false";
	const parts = (env.PARTS || ALL_PARTS.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
	const source = makeStore(env.SOURCE || "none", env);
	let targetSpec = env.TARGET || "dir:out";
	if (targetSpec === "r2" && dryRun) { log("dry run: nothing is written to r2, files go to out/"); targetSpec = "dir:out"; }
	const target = makeStore(targetSpec, env, { write: true });
	const started = new Date();
	const errors = [];
	const outputs = new Map();
	const add = (key, obj, type = "application/json; charset=utf-8") => outputs.set(key, { body: Buffer.isBuffer(obj) || obj instanceof Uint8Array ? Buffer.from(obj) : jsonBody(obj), type });

	const prevManifest = await readJson(source, "manifest.json").catch((e) => { errors.push("manifest: " + e.message); return null; });
	const status = { generated: started.toISOString(), parts: {} };

	let core = null;
	if (parts.includes("core") || parts.includes("changelog")) {
		const prevCore = await readJson(source, "core.json").catch(() => null);
		if (parts.includes("core")) {
			try {
				const r = await buildCore(prevCore, { log });
				core = r.data;
				errors.push(...r.errors.map((e) => "core " + e));
				add("core.json", core);
				status.parts.core = { versions: core.versions.length, errors: r.errors.length };
			} catch (e) { errors.push("core: " + e.message); core = prevCore; status.parts.core = { failed: e.message }; }
		} else core = prevCore;
	}

	if (parts.includes("extensions")) {
		const prevList = await readJson(source, "extensions.json").catch(() => null);
		const prevDetails = new Map();
		for (const e of prevList?.extensions ?? []) {
			const d = await readJson(source, `extensions/${e.g}/${e.a}.json`).catch(() => null);
			if (d) prevDetails.set(`${e.g}:${e.a}`, d);
		}
		try {
			const knownKeys = new Set(Object.keys(prevManifest?.files ?? {}));
			const limit = Number.parseInt(env.MIN_CORE_READS_PER_RUN ?? "", 10);
			const r = await buildExtensions(prevDetails, { log, dataBase: "/data/", knownKeys, ...(Number.isFinite(limit) && limit >= 0 ? { minCoreReadsPerRun: limit } : {}) });
			errors.push(...r.errors.map((e) => "extensions " + e));
			if (r.list.length) {
				add("extensions.json", { schema: 1, extensions: r.list });
				for (const d of r.details.values()) add(`extensions/${d.g}/${d.a}.json`, d);
				for (const [k, bytes] of r.logos) add(k, bytes, "image/png");
			}
			status.parts.extensions = { extensions: r.list.length, errors: r.errors.length };
		} catch (e) { errors.push("extensions: " + e.message); status.parts.extensions = { failed: e.message }; }
	}

	if (parts.includes("lucli")) {
		try {
			const r = await buildLucli();
			add("lucli.json", r.data);
			status.parts.lucli = { releases: r.data.releases.length, snapshots: r.data.snapshots.length };
		} catch (e) { errors.push("lucli: " + e.message); status.parts.lucli = { failed: e.message }; }
	}

	if (parts.includes("changelog")) {
		try {
			if (!core?.versions?.length) throw new Error("no core versions");
			const tickets = await fetchTickets();
			if (!tickets.length) throw new Error("no tickets");
			const byMinor = splitByMinor(core.versions.map((e) => e.v), tickets);
			for (const [m, d] of Object.entries(byMinor)) add(`changelog/${m}.json`, d);
			status.parts.changelog = { tickets: tickets.length, minors: Object.keys(byMinor).length };
		} catch (e) { errors.push("changelog: " + e.message); status.parts.changelog = { failed: e.message }; }
	}

	// cleanup: keys the index wrote before but does not produce any more (see cleanup.mjs)
	const cleanup = await planCleanup({ source, outputs, prevManifest, parts, status, errors });

	// manifest: hashes of every file the index has written (deleted files are removed)
	const manifest = { schema: 1, files: { ...(prevManifest?.files ?? {}) } };
	const changed = changedKeys(outputs, prevManifest);
	for (const [key, o] of outputs) manifest.files[key] = sha256(o.body);
	status.changed = changed;
	status.cleanup = cleanup.summary(dryRun);
	status.errors = errors.slice(0, 200);
	status.errorCount = errors.length;
	status.requests = stats.requests;
	status.seconds = Math.round((Date.now() - started.getTime()) / 1000);

	if (target) {
		// a dir target gets every file (inspection), r2 only the changed ones; manifest last
		const keys = target.name === "dir" ? [...outputs.keys()].sort() : changed;
		for (const key of keys) await target.put(key, outputs.get(key).body, outputs.get(key).type);
		await cleanup.apply({ target, source, dryRun, manifest, log });
		await target.put("status.json", jsonBody(status), "application/json; charset=utf-8");
		await target.put("manifest.json", jsonBody(manifest), "application/json; charset=utf-8");
	}

	const sizes = [...outputs].map(([k, o]) => [k, o.body.length]);
	const total = sizes.reduce((s, [, n]) => s + n, 0);
	log(`files: ${outputs.size} (${Math.round(total / 1024)} KB), changed: ${changed.length}, errors: ${errors.length}, requests: ${stats.requests}, ${status.seconds}s`);
	for (const e of errors.slice(0, 30)) log("  error: " + e);
	if (env.GITHUB_STEP_SUMMARY) {
		const big = sizes.filter(([k]) => !k.startsWith("extensions/") && !k.startsWith("logos/")).map(([k, n]) => `| ${k} | ${Math.round(n / 1024)} KB | ${changed.includes(k) ? "changed" : ""} |`).join("\n");
		appendFileSync(env.GITHUB_STEP_SUMMARY, `### download.lucee.org index${dryRun ? " (dry run)" : ""}\n\n`
			+ `${outputs.size} files, ${changed.length} changed, ${errors.length} errors, ${stats.requests} requests, ${status.seconds}s\n\n`
			+ `| file | size | |\n|---|---|---|\n${big}\n\n`
			+ (errors.length ? "Errors:\n\n" + errors.slice(0, 50).map((e) => "- " + e.replaceAll("|", "\\|")).join("\n") + "\n" : ""));
		const c = status.cleanup ?? {};
		const del = c.deleted ?? c.wouldDelete ?? [];
		if (del.length || Object.keys(c.skipped ?? {}).length) {
			appendFileSync(env.GITHUB_STEP_SUMMARY, "\nCleanup" + (dryRun ? " (dry run, nothing deleted)" : "") + ":\n\n"
				+ del.map((k) => `- ${dryRun ? "would delete" : "deleted"} ${k}`).join("\n") + (del.length ? "\n" : "")
				+ Object.entries(c.skipped ?? {}).map(([p, why]) => `- skipped ${p}: ${why}`).join("\n") + "\n");
		}
	}
	return { outputs, changed, errors, status };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
	run().then((r) => {
		// partial source errors are reported, not fatal; a part that failed completely is fatal
		const failed = Object.values(r.status.parts).some((p) => p.failed);
		process.exit(failed ? 1 : 0);
	}).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
}
