// core.json: every Lucee core version with the files that exist for it.
import { getText, head, pool, isoDate } from "./http.mjs";
import { metadataVersions, snapshotStamps, lastUpdated } from "./maven.mjs";
import {
	MAVEN_CENTRAL, MAVEN_LUCEE, SONATYPE_SNAPSHOTS, GITHUB_RELEASES, versionType, baseVersion, compareFull,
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

const SNAPSHOT_FILES = { jar: ".jar", light: "light.jar", zero: "zero.jar", lco: ".lco" };

/** files of a snapshot on the Central snapshot repository (timestamped names) */
export function snapshotEntry(v, xml) {
	const stamps = snapshotStamps(xml, baseVersion(v));
	const x = [], s = {};
	for (const [t, key] of Object.entries(SNAPSHOT_FILES)) if (stamps[key]) { x.push(t); s[t] = stamps[key]; }
	const distinct = [...new Set(Object.values(s))];
	const newest = Object.values(s).sort().pop() ?? "";
	const e = { v, t: "snapshot", d: newest ? isoDate(newest.slice(0, 8)) : "", m: "sonatype", x, s: distinct.length === 1 ? distinct[0] : s };
	if (!x.length) { e.pending = true; delete e.s; }
	if (!e.d) delete e.d;
	return e;
}

async function resolveSnapshot(v) {
	return snapshotEntry(v, await getText(`${SONATYPE_SNAPSHOTS}org/lucee/lucee/${v}/maven-metadata.xml`));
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
	const [luceeXml, centralXml, snapXml] = await Promise.all([
		getText(`${MAVEN_LUCEE}org/lucee/lucee/maven-metadata.xml`).catch((e) => { errors.push("lucee metadata: " + e.message); return null; }),
		getText(`${MAVEN_CENTRAL}org/lucee/lucee/maven-metadata.xml`).catch((e) => { errors.push("central metadata: " + e.message); return null; }),
		getText(`${SONATYPE_SNAPSHOTS}org/lucee/lucee/maven-metadata.xml`).catch((e) => { errors.push("snapshot metadata: " + e.message); return null; })
	]);
	// releases, RCs and betas from maven.lucee-services.com and Central; snapshots only from the Central snapshot repository
	const notSnapshot = (v) => versionType(v) !== "snapshot";
	const lucee = metadataVersions(luceeXml).filter(notSnapshot), central = metadataVersions(centralXml).filter(notSnapshot);
	const snapshots = metadataVersions(snapXml).filter((v) => versionType(v) === "snapshot");
	if (!lucee.length && !central.length) throw new Error("no core version list: " + errors.join("; "));
	const centralSet = new Set(central);
	const prevMap = new Map((prev?.versions ?? []).map((e) => [e.v, e]));
	let versions = mergeVersions(mergeVersions(lucee, central), snapshots);
	// a source that failed this time must not drop versions: keep the previous ones
	if (errors.length && prev) {
		const keep = [...prevMap.values()].filter((e) => snapXml ? e.t !== "snapshot" : (e.t !== "snapshot" || e.m === "sonatype")).map((e) => e.v);
		versions = mergeVersions(versions, keep);
	}
	// a snapshot can be published again under the same version (new stamp): when the repository
	// changed since the last run every snapshot is read again, else the previous entries are kept
	const snapUpdated = lastUpdated(snapXml) || prev?.snapshotsUpdated || "";
	const snapshotsChanged = !!snapXml && snapUpdated !== prev?.snapshotsUpdated;

	let resolved = 0;
	const out = await pool(versions, concurrency, async (v) => {
		const old = prevMap.get(v);
		const snap = versionType(v) === "snapshot";
		const reuse = snap ? old?.m === "sonatype" && !snapshotsChanged && isSettled(old, now.getTime()) : isSettled(old, now.getTime());
		if (reuse) return old;
		try {
			const e = snap ? await resolveSnapshot(v) : await resolveRelease(v, centralSet.has(v));
			resolved++;
			if (e.pending) e.checked = now.toISOString(); else delete e.pending;
			return e;
		} catch (err) {
			errors.push(`${v}: ${err.message}`);
			return old?.m === "lucee" && snap ? null : (old ?? null);
		}
	});
	log(`core: ${versions.length} versions (${snapshots.length} snapshots), ${resolved} resolved this run`);
	const data = { schema: 1, versions: out.filter(Boolean) };
	if (snapUpdated) data.snapshotsUpdated = snapUpdated;
	return { data, errors };
}
