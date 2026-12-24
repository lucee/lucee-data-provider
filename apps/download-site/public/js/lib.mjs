// Shared logic of download.lucee.org: used by the pages (browser), the Worker (versionlinks.cfm)
// and the index generator (Node). No dependencies, no DOM access.
// Mirrors apps/download8 (components/org/lucee/download/Util.cfc, www/index.cfm, www/versions.cfm,
// components/org/lucee/download/Changelog.cfc) so the static site shows the same thing.

export const LTS_MINOR = "7.1";
// minors never shown (overview and version lists)
export const SUPPRESS_MINORS = ["7.2"];
export const EXTENSION_GROUPS = ["org.lucee", "io.forgebox"];

export const GITHUB_RELEASES = "https://github.com/lucee/Lucee/releases/download/";
export const MAVEN_CENTRAL = "https://repo1.maven.org/maven2/";
export const MAVEN_LUCEE = "https://maven.lucee-services.com/";
// snapshots (core and extensions) are only published to the Central snapshot repository
export const SONATYPE_SNAPSHOTS = "https://central.sonatype.com/repository/maven-snapshots/";
export const LUCLI_URL = "https://lucli.lucee.org/";
export const LUCLI_SITE = "https://lucli.dev/";
export const JIRA_BROWSE = "https://luceeserver.atlassian.net/browse/";

// core download types in display order of the version tables
export const CORE_TYPES = ["win64", "linux-x64", "linux-aarch64", "express", "jar", "light", "zero", "lco", "war"];
export const CORE_LABELS = {
	"win64": "Windows", "linux-x64": "Linux x64", "linux-aarch64": "Linux arm64", "express": "Express",
	"jar": "lucee.jar", "light": "lucee-light.jar", "zero": "lucee-zero.jar", "lco": "Core (.lco)", "war": "WAR"
};
export const DL_INFO = {
	"win64":         "Windows x64 installer — guided setup wizard, installs Lucee as a Windows service with Tomcat included.",
	"linux-x64":     "Linux x64 installer — shell installer for 64-bit Linux, sets up Lucee as a system service with Tomcat.",
	"linux-aarch64": "Linux aarch64 installer — same as the x64 installer but for ARM64 (Apple Silicon, Ampere, AWS Graviton).",
	"express":       "Express ZIP — no installation needed. Unzip and run the start script. Ideal for local development or quick evaluation.",
	"jar":           "lucee.jar — drop into your servlet engine's lib/classpath folder. Lucee will download any missing dependency bundles on first start.",
	"light":         "lucee-light.jar — minimal Lucee jar with no bundled extensions. Smaller footprint; extensions are fetched on demand.",
	"lco":           "Core (.lco) — Lucee Core update file. Copy to the patches/ folder of an existing installation to update the core without reinstalling.",
	"war":           "WAR — Web ARchive for deployment on any Java Servlet container (Tomcat, Jetty, WildFly, etc.).",
	"zero":          "lucee-zero.jar — Lucee with zero bundled extensions. The smallest possible footprint; every extension is loaded on demand.",
	"docker":        "Docker Images — pre-built Lucee + Tomcat images on Docker Hub. Best for containerised and cloud deployments."
};
export const TYPE_LABELS = { release: "Release", beta: "Beta", rc: "Release Candidate", snapshot: "Snapshot", alpha: "Alpha" };

// ── versions ──────────────────────────────────────────────────────────

export function versionType(v) {
	const l = String(v).toLowerCase();
	if (l.includes("-snapshot")) return "snapshot";
	if (l.includes("-beta")) return "beta";
	if (l.includes("-alpha")) return "alpha";
	if (l.includes("-rc")) return "rc";
	return "release";
}

export function baseVersion(v) {
	return String(v).split("-")[0];
}

export function minorOf(v) {
	const p = baseVersion(v).split(".");
	return p.length >= 2 ? p[0] + "." + p[1] : "";
}

/** numeric compare of the dotted base version only (qualifier ignored), like Util.versionCompare */
export function compareBase(a, b) {
	const x = baseVersion(a).split("."), y = baseVersion(b).split(".");
	const n = Math.max(x.length, y.length);
	for (let i = 0; i < n; i++) {
		const p = parseInt(x[i] ?? "0", 10) || 0, q = parseInt(y[i] ?? "0", 10) || 0;
		if (p !== q) return p > q ? 1 : -1;
	}
	return 0;
}

// final 100, SNAPSHOT 0, BETA 50, anything else (RC, ALPHA) 75, as Changelog.cfc toSortable
const QUALIFIER_RANK = { "": 100, "SNAPSHOT": 0, "BETA": 50 };

/** zero-padded sortable key of a 4 part version (Changelog.cfc toSortable), "" when not 4 numeric parts */
export function sortable(v) {
	const s = String(v);
	const parts = baseVersion(s).split(".");
	if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return "";
	const q = s.includes("-") ? s.slice(s.lastIndexOf("-") + 1).toUpperCase() : "";
	const rank = q in QUALIFIER_RANK ? QUALIFIER_RANK[q] : 75;
	const pad = (n, w) => String(parseInt(n, 10)).padStart(w, "0");
	return `${pad(parts[0], 2)}.${pad(parts[1], 3)}.${pad(parts[2], 3)}.${pad(parts[3], 4)}.${pad(rank, 3)}`;
}

/** full order: base version, then qualifier (final > rc > beta > snapshot), newest first when used as b,a */
export function compareFull(a, b) {
	const c = compareBase(a, b);
	if (c) return c;
	const sa = sortable(a), sb = sortable(b);
	return sa < sb ? -1 : sa > sb ? 1 : 0;
}

// ── tracks (index.cfm) ────────────────────────────────────────────────

/** minor -> { hasRelease, hasBeta, latestRelease, latestBeta } for all versions (not alpha-filtered, like index.cfm) */
export function minorMap(versions) {
	const map = {};
	for (const v of versions) {
		const m = minorOf(v);
		if (!m || SUPPRESS_MINORS.includes(m)) continue;
		const e = (map[m] ??= { hasRelease: false, hasBeta: false, latestRelease: "", latestBeta: "" });
		const t = versionType(v);
		if (t === "release") {
			e.hasRelease = true;
			if (!e.latestRelease || compareBase(v, e.latestRelease) > 0) e.latestRelease = v;
		} else if (t === "beta" || t === "rc") {
			e.hasBeta = true;
			if (!e.latestBeta || compareBase(v, e.latestBeta) > 0) e.latestBeta = v;
		}
	}
	return map;
}

/** { lts, stable, edge[] } of version strings, as the overview of the current site */
export function tracks(versions) {
	const map = minorMap(versions);
	const minors = Object.keys(map).sort((a, b) => compareBase(b, a));
	let stable = "";
	const edge = [];
	for (const m of minors) {
		if (m === LTS_MINOR) continue;
		if (!map[m].hasRelease && map[m].hasBeta) edge.push(m);
		else if (map[m].hasRelease && !stable) stable = m;
	}
	edge.sort(compareBase);
	const out = { lts: null, stable: null, edge: [] };
	if (map[LTS_MINOR]?.hasRelease) out.lts = { minor: LTS_MINOR, version: map[LTS_MINOR].latestRelease };
	if (stable) out.stable = { minor: stable, version: map[stable].latestRelease };
	for (const m of edge) out.edge.push({ minor: m, version: map[m].latestBeta });
	return out;
}

// ── version lists (versions.cfm) ──────────────────────────────────────

/**
 * Groups for /versions.cfm: [{ minor, kind, versions[] }] newest first, with the same filters as today.
 * params: { track, type, minor } (strings, may be empty)
 */
export function versionGroups(versions, params = {}) {
	const track = String(params.track || "all").toLowerCase();
	const typeFilter = String(params.type || "").toLowerCase();
	const minorFilter = String(params.minor || "");
	const data = {};
	for (const v of versions) {
		if (versionType(v) === "alpha") continue;
		const m = minorOf(v);
		if (!m || SUPPRESS_MINORS.includes(m)) continue;
		(data[m] ??= []).push(v);
	}
	for (const m of Object.keys(data)) {
		const finals = new Set(data[m].filter((v) => versionType(v) === "release").map(baseVersion));
		data[m] = data[m].filter((v) => versionType(v) === "release" || !finals.has(baseVersion(v)));
	}
	const all = Object.keys(data).sort((a, b) => compareBase(b, a));
	const kind = {};
	const edge = [];
	let stable = "";
	for (const m of all) {
		if (m === LTS_MINOR) { kind[m] = "lts"; continue; }
		const hasR = data[m].some((v) => versionType(v) === "release");
		const hasB = data[m].some((v) => ["beta", "rc"].includes(versionType(v)));
		if (!hasR && hasB) { edge.push(m); kind[m] = "edge"; }
		else if (hasR && !stable) { stable = m; kind[m] = "stable"; }
		else kind[m] = "history";
	}
	let show, title, badge = "";
	if (track === "lts") { show = [LTS_MINOR]; title = "LTS Releases"; badge = "lts"; }
	else if (track === "stable") { show = [stable]; title = "Stable Releases"; badge = "stable"; }
	else if (track === "edge") { show = edge; title = "Edge Builds"; badge = "edge"; }
	else { show = all; title = typeFilter === "snapshot" ? "All Snapshots" : "All Releases"; }
	if (minorFilter) {
		if (minorFilter.includes(".")) show = show.filter((m) => m === minorFilter);
		else { show = all.filter((m) => m.split(".")[0] === minorFilter); title = "Lucee " + minorFilter + " Releases"; }
	}
	const groups = [];
	for (const m of show) {
		let list = (data[m] ?? []).slice();
		if (typeFilter) list = list.filter((v) => versionType(v) === typeFilter);
		else list = list.filter((v) => versionType(v) !== "snapshot");
		if (!list.length) continue;
		list.sort((a, b) => compareBase(b, a));
		groups.push({ minor: m, kind: kind[m] ?? "", versions: list });
	}
	return { title, badge, groups };
}

// ── core download links ───────────────────────────────────────────────

/** GitHub release asset name of a core download type */
export function githubAssetName(v, type) {
	switch (type) {
		case "jar": return `lucee-${v}.jar`;
		case "light": return `lucee-light-${v}.jar`;
		case "zero": return `lucee-zero-${v}.jar`;
		case "lco": return `${v}.lco`;
		case "express": return `lucee-express-${v}.zip`;
		case "war": return `lucee-${v}.war`;
		case "win64": return `lucee-${v}-windows-x64-installer.exe`;
		case "linux-x64": return `lucee-${v}-linux-x64-installer.run`;
		case "linux-aarch64": return `lucee-${v}-linux-aarch64-installer.run`;
	}
	return "";
}

/** 7.1+ non-snapshots take their files from the GitHub release */
export function isGithubCoreVersion(v) {
	if (versionType(v) === "snapshot") return false;
	const [ma, mi] = baseVersion(v).split(".").map((n) => parseInt(n, 10));
	if (!Number.isFinite(ma) || !Number.isFinite(mi)) return false;
	return ma > 7 || (ma === 7 && mi >= 1);
}

/** Maven file URL of a core file: repo base + org/lucee/lucee/<v>/lucee-<v>[-light|-zero].jar|.lco */
export function mavenCoreUrl(repo, v, type) {
	const dir = `${repo}org/lucee/lucee/${v}/`;
	if (type === "jar") return `${dir}lucee-${v}.jar`;
	if (type === "light" || type === "zero") return `${dir}lucee-${v}-${type}.jar`;
	if (type === "lco") return `${dir}lucee-${v}.lco`;
	return "";
}

/**
 * timestamped file of a snapshot on the Central snapshot repository:
 * <repo>/<group>/<a>/<v>/<a>-<base>-<stamp>[-<classifier>].<ext>, stamp like "20261209.014405-1"
 */
export function sonatypeSnapshotUrl(g, a, v, stamp, classifier, ext) {
	return `${SONATYPE_SNAPSHOTS}${groupPath(g)}/${a}/${v}/${a}-${baseVersion(v)}-${stamp}${classifier ? "-" + classifier : ""}.${ext}`;
}

/** stamp of one type of a snapshot entry: s is a string (all files) or { type: stamp } */
export function snapshotStamp(entry, type) {
	return typeof entry.s === "string" ? entry.s : (entry.s?.[type] ?? "");
}

/** Docker Hub tag search link of a version */
export function dockerUrl(v) {
	return "https://hub.docker.com/r/lucee/lucee/tags?name=" + encodeURIComponent(baseVersion(v));
}

/**
 * Download links of a core.json entry: { type: url }.
 * Entry: { v, t, d, g: [types on the GitHub release], gt: release tag (default: base version),
 *          m: "central"|"lucee"|"sonatype" (Maven repo of x), x: [types on Maven],
 *          s: snapshot stamp(s) when m is "sonatype", h: [types with a .sha256 on GitHub] }
 * A type in both g and x is taken from GitHub (7.1+ rule of the current site).
 */
export function coreLinks(entry) {
	const links = {};
	if (entry.m === "sonatype") {
		for (const t of entry.x ?? []) {
			const stamp = snapshotStamp(entry, t);
			if (!stamp) continue;
			links[t] = t === "lco"
				? sonatypeSnapshotUrl("org.lucee", "lucee", entry.v, stamp, "", "lco")
				: sonatypeSnapshotUrl("org.lucee", "lucee", entry.v, stamp, t === "jar" ? "" : t, "jar");
		}
	} else {
		const repo = entry.m === "central" ? MAVEN_CENTRAL : MAVEN_LUCEE;
		for (const t of entry.x ?? []) links[t] = mavenCoreUrl(repo, entry.v, t);
	}
	const tag = entry.gt || baseVersion(entry.v);
	for (const t of entry.g ?? []) links[t] = GITHUB_RELEASES + tag + "/" + githubAssetName(entry.v, t);
	return links;
}

/** SHA-256 checksum links of a core.json entry: { type: url } */
export function coreChecksums(entry) {
	const links = coreLinks(entry), out = {};
	for (const t of entry.h ?? []) if (links[t]?.startsWith(GITHUB_RELEASES)) out[t] = links[t] + ".sha256";
	return out;
}

/** core.json entry by version (exact, then case-insensitive) */
export function findCore(core, v) {
	const list = core?.versions ?? [];
	return list.find((e) => e.v === v) ?? list.find((e) => e.v.toLowerCase() === String(v).toLowerCase()) ?? null;
}

// ── extensions ────────────────────────────────────────────────────────

export function groupPath(g) {
	return String(g).replace(/\./g, "/");
}

export function artifactDisplayName(a) {
	return String(a).split("-").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

/** newest final release, else the newest version (Util.latestDisplayVersion); list sorted newest first */
export function latestDisplayVersion(versions) {
	for (const v of versions) if (versionType(v) === "release") return v;
	return versions[0] ?? "";
}

/**
 * URL of a file of an extension version entry { v, m, s }: "central" = Maven Central,
 * "sonatype" = timestamped snapshot file (stamp s), else maven.lucee-services.com
 */
export function extensionFileUrl(g, a, entry, ext) {
	if (entry.m === "sonatype") return entry.s ? sonatypeSnapshotUrl(g, a, entry.v, entry.s, "", ext) : "";
	const repo = entry.m === "central" ? MAVEN_CENTRAL : MAVEN_LUCEE;
	return `${repo}${groupPath(g)}/${a}/${entry.v}/${a}-${entry.v}.${ext}`;
}

/** .lex URL of an extension version entry */
export function extensionLexUrl(g, a, entry) {
	return extensionFileUrl(g, a, entry, "lex");
}

/**
 * "Requires Lucee" of an extension detail: the minimum Lucee version of the newest final release
 * that has one; only when no final release has one, the newest RC, beta, snapshot or alpha that has one.
 * versions: detail entries { v, t, minCore } newest first. Falls back to the top-level minCore of
 * index files generated before per-version values existed.
 */
export function extensionMinCore(d) {
	const versions = d?.versions ?? [];
	const release = versions.find((e) => e.t === "release" && e.minCore);
	if (release) return release.minCore;
	// a final release whose value is not read yet: keep what the index shows today
	if (versions.some((e) => e.t === "release" && e.minCore === undefined)) return d?.minCore || "";
	const other = versions.find((e) => e.minCore);
	if (other) return other.minCore;
	return versions.some((e) => e.minCore !== undefined) ? "" : (d?.minCore || "");
}

/** "Requires Lucee" of one version row; index files generated before per-version values only know the newest version */
export function versionMinCore(d, e) {
	if (e.minCore !== undefined) return e.minCore;
	return e.v === d?.metaVersion ? (d?.minCore || "") : "";
}

export function lexUrl(repo, g, a, v) {
	return `${repo}${groupPath(g)}/${a}/${v}/${a}-${v}.lex`;
}

// ── changelog (Changelog.cfc) ─────────────────────────────────────────

/** newest final release strictly older than `to`, preferring the same minor */
export function previousRelease(versions, to) {
	const toS = sortable(to);
	const minor = minorOf(to);
	let same = "", sameS = "", any = "", anyS = "";
	for (const v of versions) {
		if (versionType(v) !== "release") continue;
		const s = sortable(v);
		if (!s || s >= toS) continue;
		if (s > anyS) { anyS = s; any = v; }
		if (minorOf(v) === minor && s > sameS) { sameS = s; same = v; }
	}
	return same || any;
}

/** { from, tickets[] } for version `to`: tickets with a fixVersion in (from, to], newest fix first */
export function changelogFor(versions, tickets, to) {
	const from = previousRelease(versions, to);
	const toS = sortable(to);
	const fromS = from ? sortable(from) : "00.000.000.0000.000";
	const out = [];
	if (!toS) return { from, tickets: out };
	for (const t of tickets) {
		const fvs = (t.fixVersions ?? []).filter((n) => { const s = sortable(n); return s && s > fromS && s <= toS; });
		if (!fvs.length) continue;
		fvs.sort((a, b) => (sortable(b) > sortable(a) ? 1 : sortable(b) < sortable(a) ? -1 : 0));
		out.push({ key: t.key, type: t.type, summary: t.summary, fixVersions: fvs });
	}
	out.sort((a, b) => {
		const av = sortable(a.fixVersions[0]), bv = sortable(b.fixVersions[0]);
		if (av !== bv) return av < bv ? 1 : -1;
		return b.key.localeCompare(a.key, "en", { numeric: false, sensitivity: "base" });
	});
	return { from, tickets: out };
}

/** the (from, to] sortable range covered by all versions of a minor: [fromS, toS] */
export function minorRange(versions, minor) {
	let lo = "", hi = "";
	for (const v of versions) {
		if (minorOf(v) !== minor) continue;
		const s = sortable(v);
		if (!s) continue;
		const f = previousRelease(versions, v);
		const fs = f ? sortable(f) : "00.000.000.0000.000";
		if (!lo || fs < lo) lo = fs;
		if (!hi || s > hi) hi = s;
	}
	return lo && hi ? [lo, hi] : null;
}

/** Markdown of a changelog ("Feed this changelog to an AI") */
export function changelogMarkdown(version, cl) {
	const lines = ["## Lucee " + baseVersion(version) + " changelog"];
	if (cl.from) lines.push("Changes since " + baseVersion(cl.from) + ".");
	lines.push("Source: Lucee issue tracker (LDEV) — https://luceeserver.atlassian.net/projects/LDEV", "");
	for (const t of cl.tickets) {
		const fix = t.fixVersions[0] ?? "";
		lines.push(`- ${t.key} (${t.type}${fix ? ", fixed in " + fix : ""}): ${t.summary} — ${JIRA_BROWSE}${t.key}`);
	}
	return lines.join("\n");
}

// ── LuCLI (Util.cfc lucli*) ───────────────────────────────────────────

export const LUCLI_INFO = {
	"macos": "macOS binary — runs on macOS (Intel and Apple Silicon). Needs Java 21 or newer on your PATH.",
	"linux": "Linux binary — runs on x64 and aarch64 Linux. Needs Java 21 or newer on your PATH.",
	"windows": "Windows launcher (.exe) — needs Java 21 or newer on your PATH.",
	"bat": "Windows launcher script (.bat) — needs Java 21 or newer on your PATH.",
	"jar": "lucli.jar — runs anywhere with Java 21 or newer: java -jar lucli.jar",
	"zip": "Windows zip — the Windows launcher packaged as a zip file.",
	"checksums": "SHA-256 checksums of the files in this release.",
	"notes": "Release notes for this version."
};

export function lucliLinks(release) {
	const v = release.version;
	const base = `${LUCLI_URL}releases/${v}/`;
	const has = new Set(release.assets ?? []);
	const defs = [
		["macos", "macOS", `lucli-${v}-macos`, "popular"],
		["linux", "Linux", `lucli-${v}-linux`, "popular"],
		["windows", "Windows (.exe)", `lucli-${v}.exe`, "popular"],
		["bat", "Windows (.bat)", `lucli-${v}.bat`, "popular"],
		["jar", "lucli.jar", `lucli-${v}.jar`, "popular"],
		["zip", "Windows (zip)", "lucli-windows.zip", "other"],
		["checksums", "SHA-256 checksums", "checksums_sha256.txt", "other"],
		["notes", "Release notes", "RELEASE.md", "other"]
	];
	const out = [];
	for (const [key, label, file, group] of defs) {
		if (!has.has(file)) continue;
		if (key === "bat" && has.has(`lucli-${v}.exe`)) continue;
		out.push({ key, label, url: base + file, group });
	}
	return out;
}

export function lucliHasDownloads(release) {
	return lucliLinks(release).some((l) => l.group === "popular");
}

export function lucliSnapshotLinks(version = "") {
	const latest = !version;
	const base = `${LUCLI_URL}snapshots/${latest ? "latest" : version}/`;
	const n = latest ? "lucli-snapshot" : "lucli-" + version;
	return [
		{ key: "macos", label: "macOS", url: `${base}${n}-macos` },
		{ key: "linux", label: "Linux", url: `${base}${n}-linux` },
		{ key: "windows", label: "Windows (.exe)", url: `${base}${n}.exe` },
		{ key: "jar", label: "lucli.jar", url: `${base}${n}.jar` },
		{ key: "checksums", label: "SHA-256 checksums", url: `${base}SHA256SUMS` }
	];
}

export function lucliInstallCommands(version = "") {
	const pin = !!version, v = version;
	return [
		{ id: "sh", primary: true, label: "macOS / Linux",
			cmd: pin ? `curl -LsSf ${LUCLI_SITE}install.sh | LUCLI_VERSION=${v} sh` : `curl -LsSf ${LUCLI_SITE}install.sh | sh` },
		{ id: "ps", primary: true, label: "Windows (PowerShell)",
			cmd: pin
				? `powershell -ExecutionPolicy Bypass -NoProfile -Command "& { $env:LUCLI_VERSION='${v}'; irm ${LUCLI_SITE}install.ps1 | iex }"`
				: `powershell -ExecutionPolicy Bypass -NoProfile -Command "irm ${LUCLI_SITE}install.ps1 | iex"` },
		{ id: "brew", primary: false, label: "Homebrew", cmd: "brew tap cybersonic/tap\nbrew install lucli" },
		{ id: "scoop", primary: false, label: "Scoop", cmd: "scoop bucket add cybersonic https://github.com/cybersonic/scoop-bucket.git\nscoop install lucli" },
		{ id: "docker", primary: false, label: "Docker", cmd: "docker run --interactive markdrew/lucli:" + (pin ? v : "latest") + " repl" },
		{ id: "apt", primary: false, label: "APT (Debian / Ubuntu)",
			cmd: `curl -fsSL ${LUCLI_SITE}apt/gpg.key | sudo tee /usr/share/keyrings/lucli-archive-keyring.asc >/dev/null\n`
				+ `echo "deb [arch=amd64 signed-by=/usr/share/keyrings/lucli-archive-keyring.asc] ${LUCLI_SITE}apt stable main" | sudo tee /etc/apt/sources.list.d/lucli.list >/dev/null\n`
				+ "sudo apt update\nsudo apt install -y lucli" }
	];
}

// ── HTML helpers ──────────────────────────────────────────────────────

export function esc(s) {
	return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** the dl-links fragment of one core version (versions table row, /versionlinks.cfm) */
export function versionLinksHtml(entry) {
	const q = "version=" + encodeURIComponent(entry.v);
	const links = coreLinks(entry);
	let h = '<div class="dl-links">';
	for (const t of CORE_TYPES) {
		if (!links[t]) continue;
		h += `<a href="${esc(links[t])}" class="has-tooltip" data-tooltip="${esc(DL_INFO[t])}">${esc(CORE_LABELS[t])}</a>`;
	}
	if (links.jar && parseInt(baseVersion(entry.v).split(".")[0], 10) >= 9) {
		h += `<a href="/customize?core=${encodeURIComponent(entry.v)}" class="has-tooltip" data-tooltip="Build a custom Lucee 9 lucee.jar with selected extensions bundled">Customize</a>`;
	}
	h += `<a href="${esc(dockerUrl(entry.v))}" target="_blank" class="has-tooltip" data-tooltip="${esc(DL_INFO.docker)}">Docker</a>`;
	h += `<a href="/changelog.cfm?${q}" class="dl-changelog has-tooltip" data-tooltip="Changelog — issues fixed in this version">Changelog</a>`;
	return h + "</div>";
}
