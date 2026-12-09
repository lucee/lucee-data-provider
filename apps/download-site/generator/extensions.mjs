// extensions.json (overview) and extensions/<groupId>/<artifactId>.json (detail) for the groups of
// EXTENSION_GROUPS: releases from maven.lucee-services.com (and Maven Central), snapshots from the
// Central snapshot repository.
import { getText, head, pool, isoDate } from "./http.mjs";
import { groupArtifacts, metadataVersions, pomInfo, snapshotStamps, lastUpdated } from "./maven.mjs";
import { readLex, manifestValue } from "./lex.mjs";
import {
	MAVEN_LUCEE, MAVEN_CENTRAL, SONATYPE_SNAPSHOTS, EXTENSION_GROUPS, versionType, baseVersion, compareBase, compareFull, groupPath,
	artifactDisplayName, latestDisplayVersion, extensionLexUrl, extensionFileUrl
} from "../public/js/lib.mjs";

/** an extension that is listed in its group but has no version the site can link */
export class NoVersionsError extends Error {}

export const ARTIFACTS_URL = "https://artifacts.lucee.org/";

// a logo inside a .lex is only published when it is small; bigger ones need a copy on artifacts.lucee.org
export const MAX_LEX_LOGO_BYTES = 64 * 1024;

export function hostedLogoUrl(g, a) {
	return `${ARTIFACTS_URL}${g.replace(/\./g, "-")}-${a.replace(/\./g, "-")}.png`;
}

export function logoKey(g, a) {
	return `logos/${g.replace(/\./g, "-")}-${a.replace(/\./g, "-")}.png`;
}

/** versions newest first, alpha dropped unless there is nothing else (Util.getLuceeExtension) */
export function sortExtensionVersions(list) {
	const na = list.filter((v) => !v.toLowerCase().includes("-alpha"));
	const out = (na.length ? na : list).slice();
	out.sort((a, b) => compareBase(b, a) || compareFull(b, a));
	return out;
}

/** a pom image: relative "./x.png" resolved next to the .lex, http(s) kept, anything else dropped */
export function resolvePomImage(image, lex) {
	if (!image) return "";
	if (image.startsWith("./")) return lex.slice(0, lex.lastIndexOf("/") + 1) + image.slice(2).split("/").pop();
	return /^https?:\/\//.test(image) ? image : "";
}

// groups also published to Maven Central (versions there are merged in, links point to Central as today)
export const CENTRAL_GROUPS = ["org.lucee"];

/** entry of a snapshot on the Central snapshot repository, null when it has no .lex */
async function snapshotVersion(g, a, v) {
	const xml = await getText(`${SONATYPE_SNAPSHOTS}${groupPath(g)}/${a}/${v}/maven-metadata.xml`);
	const stamp = snapshotStamps(xml, baseVersion(v))[".lex"];
	return stamp ? { v, t: "snapshot", d: isoDate(stamp.slice(0, 8)), m: "sonatype", s: stamp } : null;
}

async function versionDate(g, a, v, repo) {
	const dir = `${repo}${groupPath(g)}/${a}/${v}/`;
	// the pom is small; its Last-Modified is the publish date. Some versions only have the .lex
	for (const f of [`${a}-${v}.pom`, `${a}-${v}.lex`]) {
		const r = await head(dir + f);
		if (r.exists) return isoDate(r.lastModified);
	}
	return "";
}

/**
 * one extension. prev: previous detail file (reused for versions already dated and for the
 * metadata of an unchanged latest version). Returns { detail, logo: Uint8Array|null }.
 */
export async function buildExtension(g, a, prev, { concurrency = 8, errors = [], dataBase = "/data/", knownKeys = null } = {}) {
	const xml = await getText(`${MAVEN_LUCEE}${groupPath(g)}/${a}/maven-metadata.xml`);
	let snapXml;
	try { snapXml = await getText(`${SONATYPE_SNAPSHOTS}${groupPath(g)}/${a}/maven-metadata.xml`); }
	catch (e) { errors.push(`${g}:${a} snapshot metadata: ${e.message}`); }
	let central = [];
	if (CENTRAL_GROUPS.includes(g)) {
		try { central = metadataVersions(await getText(`${MAVEN_CENTRAL}${groupPath(g)}/${a}/maven-metadata.xml`)); }
		catch (e) { errors.push(`${g}:${a} central metadata: ${e.message}`); central = (prev?.versions ?? []).filter((x) => x.m === "central").map((x) => x.v); }
	}
	const isSnap = (v) => versionType(v) === "snapshot";
	const prevEntries = new Map((prev?.versions ?? []).map((e) => [e.v, e]));
	// snapshots only from the Central snapshot repository; when it could not be read the previous ones stay
	const snapshots = snapXml === undefined
		? [...prevEntries.values()].filter((e) => e.m === "sonatype").map((e) => e.v)
		: metadataVersions(snapXml).filter(isSnap);
	const snapUpdated = snapXml === undefined ? (prev?.snapshotsUpdated ?? "") : lastUpdated(snapXml);
	const snapshotsChanged = snapXml !== undefined && snapUpdated !== (prev?.snapshotsUpdated ?? "");
	const onCentral = new Set(central.filter((v) => !isSnap(v)));
	const versions = sortExtensionVersions([...new Set([...metadataVersions(xml).filter((v) => !isSnap(v)), ...onCentral, ...snapshots])]);
	if (!versions.length) throw new NoVersionsError(`${g}:${a}: no versions`);
	// a version seen before keeps its date (also an unknown one), only the newest are asked again
	const retry = new Set(versions.slice(0, 3));
	const dated = (await pool(versions, concurrency, async (v) => {
		const old = prevEntries.get(v);
		if (isSnap(v)) {
			// a snapshot can be published again under the same version: read again when the repository changed
			if (old?.m === "sonatype" && old.s && !snapshotsChanged) return old;
			try { return await snapshotVersion(g, a, v); }
			catch (err) { errors.push(`${g}:${a}:${v} snapshot: ${err.message}`); return old?.m === "sonatype" ? old : null; }
		}
		const e = { v, t: versionType(v), d: old?.d || "" };
		if (onCentral.has(v)) e.m = "central";
		if (!e.d && (!old || retry.has(v))) {
			try { e.d = await versionDate(g, a, v, e.m ? MAVEN_CENTRAL : MAVEN_LUCEE); }
			catch (err) { errors.push(`${g}:${a}:${v} date: ${err.message}`); }
		}
		return e;
	})).filter(Boolean);
	if (!dated.length) throw new NoVersionsError(`${g}:${a}: no versions`);
	versions.splice(0, versions.length, ...dated.map((e) => e.v));
	const latest = versions[0];
	const display = latestDisplayVersion(versions);
	let logo = null;
	let meta;
	// reuse the metadata of an unchanged latest version, unless its logo file is not in the bucket
	const logoMissing = prev?.image?.startsWith(dataBase) && knownKeys && !knownKeys.has(logoKey(g, a));
	if (prev && prev.metaVersion === latest && prev.id && !logoMissing) {
		meta = { name: prev.name, description: prev.description, id: prev.id, minCore: prev.minCore, image: prev.image };
	} else {
		const latestEntry = dated[0];
		const lex = extensionLexUrl(g, a, latestEntry);
		const pom = pomInfo(await getText(extensionFileUrl(g, a, latestEntry, "pom")).catch(() => null));
		let mf = {};
		try {
			const r = await readLex(lex);
			mf = r.manifest;
			logo = r.logo;
		} catch (e) { errors.push(`${g}:${a}:${latest} lex: ${e.message}`); }
		meta = {
			name: pom?.name || manifestValue(mf, "name") || artifactDisplayName(a),
			description: manifestValue(mf, "description") || pom?.description || "",
			id: manifestValue(mf, "id") || pom?.properties?.id || "",
			minCore: manifestValue(mf, "lucee-core-version") || "",
			image: ""
		};
		// logo: hosted copy first, then the logo inside the .lex, then the pom image
		const hosted = hostedLogoUrl(g, a);
		let hostedOk = false;
		try { hostedOk = (await head(hosted)).exists; } catch { /* transient: try the others */ }
		if (hostedOk) { meta.image = hosted; logo = null; }
		else if (logo?.length && logo.length <= MAX_LEX_LOGO_BYTES) meta.image = dataBase + logoKey(g, a);
		else {
			if (logo?.length) errors.push(`${g}:${a}: logo in the .lex is ${Math.round(logo.length / 1024)} KB, not published (add a copy to ${hostedLogoUrl(g, a)})`);
			logo = null;
			meta.image = resolvePomImage(pom?.properties?.image ?? "", lex);
		}
	}
	const detail = {
		schema: 1, g, a, ...meta, metaVersion: latest,
		...(snapUpdated ? { snapshotsUpdated: snapUpdated } : {}),
		latest: display, latestDate: dated.find((e) => e.v === display)?.d ?? "",
		versions: dated
	};
	return { detail, logo };
}

/** artifact ids of a group */
export async function groupList(g) {
	return groupArtifacts(await getText(`${MAVEN_LUCEE}${groupPath(g)}/maven-metadata.xml`));
}

/** overview entry; url = .lex of the version shown as latest (the "Download .lex" button of the card) */
export function overviewEntry(d) {
	const shown = (d.versions ?? []).find((e) => e.v === d.latest);
	return {
		g: d.g, a: d.a, name: d.name, image: d.image, latest: d.latest, latestDate: d.latestDate,
		url: shown ? extensionLexUrl(d.g, d.a, shown) : ""
	};
}

/**
 * all extensions. prevDetails: Map "g:a" -> previous detail. Returns { list, details: Map, logos: Map key->bytes, errors }
 */
export async function buildExtensions(prevDetails, { concurrency = 6, log = () => {}, dataBase, knownKeys } = {}) {
	const errors = [];
	const details = new Map(), logos = new Map();
	for (const g of EXTENSION_GROUPS) {
		let artifacts;
		try { artifacts = await groupList(g); }
		catch (e) { errors.push(`${g}: ${e.message}`); artifacts = []; }
		if (!artifacts.length) {
			// keep what we had for this group
			for (const [k, d] of prevDetails) if (d.g === g) details.set(k, d);
			continue;
		}
		await pool(artifacts, concurrency, async (a) => {
			const key = `${g}:${a}`;
			try {
				const { detail, logo } = await buildExtension(g, a, prevDetails.get(key), { errors, dataBase, knownKeys });
				details.set(key, detail);
				if (logo?.length) logos.set(logoKey(g, a), logo);
			} catch (e) {
				errors.push(`${key}: ${e.message}`);
				// no versions left (e.g. only snapshots that are not on the snapshot repository): drop it
				if (!(e instanceof NoVersionsError) && prevDetails.has(key)) details.set(key, prevDetails.get(key));
			}
		});
	}
	const list = [...details.values()].map(overviewEntry)
		.sort((x, y) => { const p = x.name.toLowerCase(), q = y.name.toLowerCase(); return p < q ? -1 : p > q ? 1 : 0; });
	log(`extensions: ${list.length}, ${logos.size} logos from .lex files`);
	return { list, details, logos, errors };
}
