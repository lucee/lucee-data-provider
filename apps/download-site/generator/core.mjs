// core.json: every Lucee core version with the files that exist for it.
import { getText, head, pool, isoDate } from "./http.mjs";
import { metadataVersions, snapshotFiles } from "./maven.mjs";
import {
	MAVEN_CENTRAL, MAVEN_LUCEE, GITHUB_RELEASES, versionType, baseVersion, compareFull,
	isGithubCoreVersion, githubAssetName, mavenCoreUrl
} from "../public/js/lib.mjs";

const MAVEN_TYPES = ["jar", "light", "zero", "lco"];
const GITHUB_TYPES = ["jar", "light", "zero", "lco", "express", "war", "win64", "linux-x64", "linux-aarch64"];
const LEGACY_RELEASE_GITHUB = ["win64", "linux-x64", "linux-aarch64", "war"];
// a version whose files are missing is checked again after this many hours (files may be uploaded late)
export const RECHECK_HOURS = 6;

/** union of the version lists, newest first */
export function mergeVersions(lucee, central) {
	const set = new Set([...lucee, ...central]);
	return [...set].sort((a, b) => compareFull(b, a));
}

/** is a previous entry final (never probed again)? */
export function isSettled(entry, now = Date.now()) {
	if (!entry) return false;
	if (!entry.pending) return true;
	return now - Date.parse(entry.checked || 0) < RECHECK_HOURS * 3600_000;
}

async function resolveSnapshot(v) {
	const xml = await getText(`${MAVEN_LUCEE}org/lucee/lucee/${v}/maven-metadata.xml`);
	const { files, lastUpdated } = snapshotFiles(xml);
	const x = [];
	for (const f of files) {
		const t = f.extension === "lco" ? "lco" : f.extension === "jar" ? (f.classifier || "jar") : "";
		if (MAVEN_TYPES.includes(t) && !x.includes(t)) x.push(t);
	}
	x.sort((a, b) => MAVEN_TYPES.indexOf(a) - MAVEN_TYPES.indexOf(b));
	return { v, t: "snapshot", d: isoDate(lastUpdated), m: "lucee", x, pending: x.length === 0 };
}

async function resolveMaven(v, onCentral) {
	const repo = onCentral ? MAVEN_CENTRAL : MAVEN_LUCEE;
	const x = [];
	let d = "";
	for (const t of MAVEN_TYPES) {
		const r = await head(mavenCoreUrl(repo, v, t));
		if (r.exists) { x.push(t); if (t === "jar") d = isoDate(r.lastModified); }
	}
	return { m: onCentral ? "central" : "lucee", x, d };
}

async function resolveGithub(v) {
	const base = baseVersion(v);
	const tags = base === v ? [base] : [base, v];
	for (const tag of tags) {
		const g = [], h = [];
		let d = "";
		for (const t of GITHUB_TYPES) {
			const url = `${GITHUB_RELEASES}${tag}/${githubAssetName(v, t)}`;
			const r = await head(url);
			if (!r.exists) continue;
			g.push(t);
			if (t === "jar") d = isoDate(r.lastModified);
			if ((await head(url + ".sha256")).exists) h.push(t);
		}
		if (g.length) return { g, h, gt: tag === base ? undefined : tag, d };
	}
	return { g: [], h: [] };
}

/** resolve the files of one non-snapshot version */
async function resolveRelease(v, onCentral) {
	const t = versionType(v);
	const e = { v, t };
	if (isGithubCoreVersion(v)) {
		const gh = await resolveGithub(v);
		Object.assign(e, { g: gh.g, h: gh.h });
		if (gh.gt) e.gt = gh.gt;
		e.d = gh.d;
		// files that are not on the release keep their Maven link (as the current site)
		const missing = MAVEN_TYPES.filter((x) => !gh.g.includes(x));
		if (missing.length) {
			const mv = await resolveMaven(v, onCentral);
			const x = mv.x.filter((y) => missing.includes(y));
			if (x.length) { e.m = mv.m; e.x = x; }
			if (!e.d) e.d = mv.d;
		}
		e.pending = !gh.g.length && !e.x?.length;
	} else {
		const mv = await resolveMaven(v, onCentral);
		e.m = mv.m; e.x = mv.x; e.d = mv.d;
		// installers and war: GitHub release of the final version; express for every non-snapshot (current site)
		e.g = (t === "release" ? LEGACY_RELEASE_GITHUB.slice() : []).concat(["express"]);
		e.pending = !mv.x.length;
	}
	if (!e.d) delete e.d;
	return e;
}

/**
 * Build core.json. prev: previous core.json (or null). Returns { data, errors[] }.
 * Throws when no version list could be read at all (the caller keeps the previous file).
 */
export async function buildCore(prev, { concurrency = 12, log = () => {}, now = new Date() } = {}) {
	const errors = [];
	const [luceeXml, centralXml] = await Promise.all([
		getText(`${MAVEN_LUCEE}org/lucee/lucee/maven-metadata.xml`).catch((e) => { errors.push("lucee metadata: " + e.message); return null; }),
		getText(`${MAVEN_CENTRAL}org/lucee/lucee/maven-metadata.xml`).catch((e) => { errors.push("central metadata: " + e.message); return null; })
	]);
	const lucee = metadataVersions(luceeXml), central = metadataVersions(centralXml);
	if (!lucee.length && !central.length) throw new Error("no core version list: " + errors.join("; "));
	const centralSet = new Set(central);
	const prevMap = new Map((prev?.versions ?? []).map((e) => [e.v, e]));
	// a source that failed this time must not drop versions: keep the previous ones
	let versions = mergeVersions(lucee, central);
	if (errors.length && prev) versions = mergeVersions(versions, [...prevMap.keys()]);

	let resolved = 0;
	const out = await pool(versions, concurrency, async (v) => {
		const old = prevMap.get(v);
		if (isSettled(old, now.getTime())) return old;
		try {
			const e = versionType(v) === "snapshot" ? await resolveSnapshot(v) : await resolveRelease(v, centralSet.has(v));
			resolved++;
			if (e.pending) e.checked = now.toISOString(); else delete e.pending;
			return e;
		} catch (err) {
			errors.push(`${v}: ${err.message}`);
			return old ?? null;
		}
	});
	log(`core: ${versions.length} versions, ${resolved} resolved this run`);
	return {
		data: { schema: 1, versions: out.filter(Boolean) },
		errors
	};
}
