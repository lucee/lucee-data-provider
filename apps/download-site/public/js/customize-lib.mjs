// Shared Lucee 9 custom JAR recipe logic: used by both the Cloudflare Worker (src/custom-jar.mjs)
// and the browser customizer page (public/js/customize.mjs). No DOM access, no dependencies.

import { baseVersion, versionType, compareFull } from "./lib.mjs";

export const MAX_EXTENSIONS = 30;
export const MAX_TOTAL_BYTES = 90 * 1024 * 1024; // 90 MiB safety cap for Cloudflare Workers
export const RECIPE_SCHEMA_VERSION = "v1";

const WEB_EXTENSIONS = [
	"org.lucee:administrator-extension",
	"org.lucee:documentation-extension",
	"org.lucee:mysql-jdbc-extension",
	"org.lucee:postgresql-jdbc-extension",
	"org.lucee:mssql-jdbc-extension",
	"org.lucee:image-extension",
	"org.lucee:mail-extension",
	"org.lucee:pdf-extension",
	"org.lucee:s3-extension",
	"org.lucee:compress-extension",
	"org.lucee:esapi-extension",
	"org.lucee:scheduler-classic-extension"
];

const FULL_EXTENSIONS = [
	...WEB_EXTENSIONS,
	"org.lucee:ftp-extension",
	"org.lucee:markdown-extension",
	"org.lucee:smb-extension",
	"org.lucee:osgi-extension"
];

export const PRESETS = {
	minimal: {
		id: "minimal",
		label: "Minimal",
		description: "Lucee 9 core only — no bundled extensions.",
		extensions: []
	},
	web: {
		id: "web",
		label: "Web",
		description: "Standard web app stack: Administrator, Documentation, MySQL, PostgreSQL, MSSQL, Image, Mail, PDF, S3, Compress, ESAPI, and Classic Scheduler.",
		extensions: WEB_EXTENSIONS
	},
	full: {
		id: "full",
		label: "Full",
		description: "All 16 default Lucee 9 extensions (Web preset plus FTP, Markdown, SMB, and OSGi).",
		extensions: FULL_EXTENSIONS
	}
};

export const EXTENSION_ALIASES = {
	admin: "org.lucee:administrator-extension",
	administrator: "org.lucee:administrator-extension",
	doc: "org.lucee:documentation-extension",
	docs: "org.lucee:documentation-extension",
	documentation: "org.lucee:documentation-extension",
	mysql: "org.lucee:mysql-jdbc-extension",
	postgres: "org.lucee:postgresql-jdbc-extension",
	postgresql: "org.lucee:postgresql-jdbc-extension",
	mssql: "org.lucee:mssql-jdbc-extension",
	oracle: "org.lucee:oracle-jdbc-extension",
	h2: "org.lucee:h2-jdbc-extension",
	hsqldb: "org.lucee:hsqldb-jdbc-extension",
	sqlite: "org.lucee:sqlite-jdbc-extension",
	jtds: "org.lucee:jtds-jdbc-extension",
	image: "org.lucee:image-extension",
	mail: "org.lucee:mail-extension",
	pdf: "org.lucee:pdf-extension",
	s3: "org.lucee:s3-extension",
	compress: "org.lucee:compress-extension",
	esapi: "org.lucee:esapi-extension",
	scheduler: "org.lucee:scheduler-classic-extension",
	ftp: "org.lucee:ftp-extension",
	markdown: "org.lucee:markdown-extension",
	smb: "org.lucee:smb-extension",
	osgi: "org.lucee:osgi-extension",
	http: "org.lucee:http-extension",
	redis: "org.lucee:redis-extension",
	hibernate: "org.lucee:hibernate-extension",
	mongodb: "org.lucee:mongodb-extension",
	lucene: "org.lucee:lucene-extension",
	ehcache: "org.lucee:ehcache-extension",
	chart: "org.lucee:chart-extension",
	websocket: "org.lucee:websocket-extension",
	argon2: "org.lucee:argon2-extension",
	yaml: "org.lucee:yaml-extension",
	saml: "org.lucee:saml-extension",
	ajax: "org.lucee:ajax-extension",
	form: "org.lucee:form-extension"
};

const VALID_TOKEN = /^[A-Za-z0-9._:-]+$/;
const VALID_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isLucee9Version(v) {
	const major = parseInt(baseVersion(v).split(".")[0], 10);
	return Number.isFinite(major) && major >= 9;
}

/** True for rolling core specifiers like "9", "9.0", "latest". */
export function isRollingCoreSpec(spec) {
	const s = String(spec ?? "").trim().toLowerCase();
	return s === "" || s === "latest" || s === "9" || /^9\.\d+$/.test(s);
}

/** Resolve a core version spec against core.json entries (Lucee 9.0+ only). */
export function resolveCoreEntry(coreData, spec, allowPrerelease = false) {
	const all9 = (coreData?.versions ?? [])
		.filter((e) => isLucee9Version(e.v))
		.sort((a, b) => compareFull(b.v, a.v));

	if (!all9.length) return { error: "No Lucee 9 builds are available in the index yet.", status: 404 };

	const raw = String(spec ?? "").trim();
	if (isRollingCoreSpec(raw)) {
		const minorPrefix = /^9\.\d+$/.test(raw) ? raw + "." : "";
		const matching = minorPrefix ? all9.filter((e) => baseVersion(e.v).startsWith(minorPrefix)) : all9;
		const finals = matching.filter((e) => versionType(e.v) === "release");
		if (finals.length) return { entry: finals[0], rolling: true };
		// Before 9.0 final ships, fall back to latest prerelease/alpha if opted in or no finals exist yet
		const nonSnap = matching.filter((e) => versionType(e.v) !== "snapshot");
		if (nonSnap.length && (allowPrerelease || !finals.length)) {
			return { entry: nonSnap[0], rolling: true, prereleaseFallback: true };
		}
		if (allowPrerelease && matching.length) return { entry: matching[0], rolling: true };
		return { error: `No Lucee 9 release found for "${raw || "9.0"}". Pass prerelease=1 to include pre-releases.`, status: 404 };
	}

	if (!VALID_VERSION.test(raw) || !isLucee9Version(raw)) {
		return { error: `Core version must be Lucee 9.0 or newer (got "${raw}").`, status: 400 };
	}
	const entry = all9.find((e) => e.v === raw);
	if (!entry) return { error: `Unknown Lucee 9 core version "${raw}".`, status: 404 };
	if (versionType(entry.v) === "snapshot" && !allowPrerelease) {
		return { error: `Snapshot core version "${raw}" requires prerelease=1.`, status: 400 };
	}
	return { entry, rolling: false };
}

/** Resolve an extension reference (groupId:artifactId, alias, or artifactId) against extensions.json. */
export function resolveExtensionRef(ref, catalogExtensions) {
	const raw = String(ref ?? "").trim();
	if (!raw || !VALID_TOKEN.test(raw)) return null;
	const lower = raw.toLowerCase();

	// 1. Explicit groupId:artifactId
	if (raw.includes(":")) {
		const parts = raw.split(":");
		if (parts.length !== 2) return null;
		const [g, a] = parts;
		return catalogExtensions.find((e) => e.g.toLowerCase() === g.toLowerCase() && e.a.toLowerCase() === a.toLowerCase()) ?? null;
	}

	// 2. Known short alias
	if (EXTENSION_ALIASES[lower]) {
		const [g, a] = EXTENSION_ALIASES[lower].split(":");
		return catalogExtensions.find((e) => e.g === g && e.a === a) ?? null;
	}

	// 3. Exact artifactId (only if unambiguous; prefer org.lucee)
	const byArt = catalogExtensions.filter((e) => e.a.toLowerCase() === lower);
	if (byArt.length === 1) return byArt[0];
	if (byArt.length > 1) return byArt.find((e) => e.g === "org.lucee") ?? null;

	// 4. ArtifactId without "-extension" suffix (unambiguous)
	const byShort = catalogExtensions.filter((e) => e.a.toLowerCase() === `${lower}-extension`);
	if (byShort.length === 1) return byShort[0];
	if (byShort.length > 1) return byShort.find((e) => e.g === "org.lucee") ?? null;

	return null;
}

/** Parse ?ext=item1@ver,item2 into [{ ref, version }]. */
export function parseExtParam(raw) {
	const s = String(raw ?? "").trim();
	if (!s) return { items: [] };
	const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
	if (parts.length > MAX_EXTENSIONS) {
		return { error: `Too many extensions requested (max ${MAX_EXTENSIONS}).`, status: 400 };
	}
	const items = [];
	for (const p of parts) {
		const at = p.indexOf("@");
		if (at === -1) {
			if (!VALID_TOKEN.test(p)) return { error: `Invalid extension identifier "${p}".`, status: 400 };
			items.push({ ref: p, version: "" });
		} else {
			const ref = p.slice(0, at).trim();
			const version = p.slice(at + 1).trim();
			if (!ref || !VALID_TOKEN.test(ref)) return { error: `Invalid extension identifier "${p}".`, status: 400 };
			if (!version || !VALID_VERSION.test(version)) return { error: `Invalid extension version in "${p}".`, status: 400 };
			items.push({ ref, version });
		}
	}
	return { items };
}

/** Sort extensions canonically by groupId, then artifactId, then version. */
export function sortExtensions(extensions) {
	return extensions.slice().sort((a, b) =>
		a.groupId.localeCompare(b.groupId)
		|| a.artifactId.localeCompare(b.artifactId)
		|| a.version.localeCompare(b.version)
	);
}

/** Canonical deterministic recipe key used for hashing & manifest metadata. */
export function canonicalRecipeString(coreVersion, extensions) {
	const sorted = sortExtensions(extensions);
	const extPart = sorted.map((e) => `${e.groupId}:${e.artifactId}@${e.version}`).join(",");
	return `${RECIPE_SCHEMA_VERSION}|core=${coreVersion}|ext=${extPart}`;
}

/** Compact ext query value: drops "org.lucee:" prefix for readability, keeps other groups explicit. */
export function formatExtQuery(extensions, { includeVersion = true } = {}) {
	return sortExtensions(extensions)
		.map((e) => {
			const id = e.groupId === "org.lucee" ? e.artifactId : `${e.groupId}:${e.artifactId}`;
			return includeVersion && e.version ? `${id}@${e.version}` : id;
		})
		.join(",");
}

export function buildPinnedQuery({ core, extensions, prerelease = false }) {
	const params = new URLSearchParams();
	params.set("core", core);
	const ext = formatExtQuery(extensions, { includeVersion: true });
	if (ext) params.set("ext", ext);
	if (prerelease) params.set("prerelease", "1");
	return params.toString();
}

export function buildPermalink(origin, { core, extensions, prerelease = false }) {
	return `${origin}/customize?${buildPinnedQuery({ core, extensions, prerelease })}`;
}

export function buildRollingPermalink(origin, { coreMinor = "9.0", preset = "", extensions = [], prerelease = false }) {
	const params = new URLSearchParams();
	params.set("core", coreMinor);
	if (preset && PRESETS[preset]) {
		params.set("preset", preset);
	} else {
		const ext = formatExtQuery(extensions, { includeVersion: false });
		if (ext) params.set("ext", ext);
	}
	if (prerelease) params.set("prerelease", "1");
	return `${origin}/customize?${params.toString()}`;
}

export function customJarFilename(coreVersion, hashHex) {
	return `lucee-${coreVersion}-custom-${hashHex.slice(0, 12)}.jar`;
}

/** Build a .CFConfig.json snippet equivalent to the selected extensions. */
export function buildCfConfigSnippet(extensions) {
	const sorted = sortExtensions(extensions);
	return JSON.stringify({
		extensions: sorted.map((e) => ({ maven: `${e.groupId}:${e.artifactId}:${e.version}` }))
	}, null, 2);
}

/** Build a reproducible curl + sha256sum CLI snippet. */
export function buildCurlSnippet(origin, { core, extensions, prerelease = false, filename }) {
	const q = buildPinnedQuery({ core, extensions, prerelease });
	const jarUrl = `${origin}/api/custom-jar?${q}`;
	const shaUrl = `${origin}/api/custom-jar.sha256?${q}`;
	const outName = filename || `lucee-${core}-custom.jar`;
	return [
		`curl -fSL "${jarUrl}" -o "${outName}"`,
		`curl -fSL "${shaUrl}" | sha256sum -c -`
	].join("\n");
}
