// Renders the pages of download.lucee.org from the JSON in /data/ (written by the index job).
// The markup and classes follow apps/download8/www/*.cfm so download.css applies unchanged.
import {
	esc, tracks, versionGroups, coreLinks, coreChecksums, findCore, baseVersion, versionType, dockerUrl,
	DL_INFO, TYPE_LABELS, versionLinksHtml, changelogFor, changelogMarkdown, minorOf, JIRA_BROWSE,
	lucliLinks, lucliHasDownloads, lucliSnapshotLinks, lucliInstallCommands, LUCLI_INFO, LUCLI_SITE,
	artifactDisplayName, extensionLexUrl, extensionMinCore, versionMinCore
} from "./lib.mjs";

const app = document.getElementById("app");
const params = new URLSearchParams(location.search);
const enc = encodeURIComponent;

async function data(key) {
	const res = await fetch("/data/" + key);
	if (!res.ok) throw new Error(key + ": HTTP " + res.status);
	return res.json();
}

function fail(msg) {
	app.innerHTML = `<p class="text-muted load-error">${esc(msg)}</p>`;
}

function copyButtons(root = document) {
	root.querySelectorAll(".copy-btn").forEach((btn) => {
		btn.addEventListener("click", () => {
			const pre = document.getElementById(btn.dataset.copy);
			if (!pre || !navigator.clipboard) return;
			navigator.clipboard.writeText(pre.textContent).then(() => {
				btn.textContent = "Copied!";
				btn.classList.add("copied");
				setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("copied"); }, 2000);
			});
		});
	});
}

const EDGE_DESC = "Cutting-edge features in active development. Help shape the next major version.";
const info = (key, table = DL_INFO) => ` <i class="info-icon" data-tooltip="${esc(table[key])}">i</i>`;

// ── overview ──────────────────────────────────────────────────────────

function trackCard(t, kind, core) {
	const entry = findCore(core, t.version) ?? { v: t.version };
	const lnk = coreLinks(entry), sha = coreChecksums(entry);
	const li = (key, label) => lnk[key]
		? `<li><a href="${esc(lnk[key])}">${label}</a>${sha[key] ? ` <a class="sha256-link" href="${esc(sha[key])}" title="SHA-256 checksum (sha256sum -c)">SHA-256</a>` : ""}${info(key)}</li>` : "";
	const meta = {
		lts: ["lts", "LTS", "Long-Term Support", "Production-hardened, security-patched for the long haul. Recommended for enterprise deployments."],
		stable: ["stable", "Stable", "Latest stable", "The current production-ready release with the latest features and improvements."],
		edge: ["edge", "Edge", "Beta preview", EDGE_DESC]
	}[kind];
	const releasesLink = `<a href="/versions.cfm?track=${kind}&amp;minor=${enc(t.minor.split(".")[0])}">All releases</a>`;
	const snapTrack = kind === "edge" ? "edge" : "all";
	return `<article class="track-card">
	<div class="track-card-header">
		<span class="track-badge ${meta[0]}">${meta[1]}</span>
		<div class="track-meta"><h2>${esc(baseVersion(t.version))}</h2><div class="track-label">${meta[2]} — ${esc(t.minor)}.x</div></div>
	</div>
	<div class="track-card-body">
		<p class="track-desc">${meta[3]}</p>
		<div class="dl-group-label">Popular downloads</div>
		<ul class="dl-list">
			<li><a href="${esc(dockerUrl(t.version))}" target="_blank">Docker Images</a>${info("docker")}</li>
			${li("linux-x64", "Linux x64")}${li("linux-aarch64", "Linux aarch64")}${li("jar", "lucee.jar")}${li("lco", "Core (.lco)")}
		</ul>
		<details class="dl-other-formats">
			<summary class="dl-group-label">Other downloads</summary>
			<ul class="dl-list">${li("win64", "Windows x64")}${li("express", "Express (ZIP)")}${li("light", "lucee-light.jar")}${li("zero", "lucee-zero.jar")}${li("war", "WAR")}</ul>
		</details>
	</div>
	<div class="track-card-footer">
		${releasesLink}
		<span class="footer-sep">|</span>
		<a href="/versions.cfm?track=${snapTrack}&amp;minor=${enc(t.minor)}&amp;type=snapshot">All snapshots</a>
		${parseInt(t.minor, 10) >= 9 ? `<span class="footer-sep">|</span><a href="/customize?core=${enc(t.version)}">Customize</a>` : ""}
		<a href="/changelog.cfm?version=${enc(t.version)}" class="track-changelog-link">Changelog</a>
	</div>
</article>`;
}

function lucliSection(lucli) {
	const rel = (lucli.releases ?? []).find((r) => r.version === lucli.latestRelease);
	if (!rel) return "";
	const links = lucliLinks(rel), cmds = lucliInstallCommands();
	const dl = (g) => links.filter((l) => l.group === g).map((l) => `<li><a href="${esc(l.url)}">${esc(l.label)}</a>${info(l.key, LUCLI_INFO)}</li>`).join("");
	const code = (c) => `<div class="code-block"><button class="copy-btn" data-copy="lucli-home-${c.id}">Copy</button><pre id="lucli-home-${c.id}">${esc(c.cmd)}</pre></div>`;
	return `<section class="lucli-section" id="lucli">
	<h2 class="section-title">LuCLI</h2>
	<p class="lucli-intro">The Lucee command line: run CFML scripts and start a Lucee server for any project folder with a single command. Works with Lucee 6.2 and later and needs Java 21 or newer.</p>
	<div class="lucli-grid">
		<article class="track-card">
			<div class="track-card-header"><span class="track-badge cli">CLI</span><div class="track-meta"><h2>${esc(rel.version)}</h2><div class="track-label">Latest release</div></div></div>
			<div class="track-card-body">
				<div class="dl-group-label">Popular downloads</div><ul class="dl-list">${dl("popular")}</ul>
				<details class="dl-other-formats"><summary class="dl-group-label">Other downloads</summary><ul class="dl-list">${dl("other")}</ul></details>
			</div>
			<div class="track-card-footer"><a href="/lucli.cfm">All releases</a><span class="footer-sep">|</span><a href="${esc(LUCLI_SITE)}docs/" target="_blank">Documentation</a></div>
		</article>
		<article class="track-card lucli-install">
			<div class="track-card-header"><span class="track-badge cli">Install</span><div class="track-meta"><h2>One-line install</h2><div class="track-label">Installs the latest release</div></div></div>
			<div class="track-card-body">
				${cmds.filter((c) => c.primary).map((c) => `<div class="dl-group-label">${esc(c.label)}</div>${code(c)}`).join("")}
				<details class="dl-other-formats"><summary class="dl-group-label">More ways to install</summary><div class="lucli-more">
				${cmds.filter((c) => !c.primary).map((c) => `<div class="lucli-more-label">${esc(c.label)}</div>${code(c)}`).join("")}
				</div></details>
			</div>
			<div class="track-card-footer"><a href="/lucli.cfm#install">Install a specific version</a></div>
		</article>
	</div>
	${lucli.latestSnapshot ? `<p class="text-muted text-small lucli-snapshot-note">Preview build of the next version: <a href="/lucli.cfm#snapshots">${esc(lucli.latestSnapshot)}</a> &mdash; for testing only, use a release for anything lasting.</p>` : ""}
</section>
<hr class="section-divider">`;
}

const lexLink = (u) => u ? `<a class="btn-dl primary" href="${esc(u)}">Download</a>` : "";

function extensionCard(e) {
	const href = `/extension.cfm?groupId=${enc(e.g)}&artifactId=${enc(e.a)}`;
	return `<div class="ext-card" role="link" tabindex="0" data-href="${esc(href)}" data-name="${esc(e.name.toLowerCase())}">
	<div class="ext-card-header">
		${e.image ? `<img class="ext-card-logo" src="${esc(e.image)}" alt="${esc(e.name)} logo" loading="lazy">` : ""}
		<div>
			<h3>${esc(e.name)}</h3>
			<div class="ext-artifact">${esc(e.g)}:${esc(e.a)}</div>
			${e.latest ? `<div class="ext-card-version">${esc(e.latest)}${e.latestDate ? " · " + esc(fmtDate(e.latestDate)) : ""}</div>` : ""}
		</div>
		<span class="ext-card-arrow">→</span>
	</div>
	${e.url ? `<div class="ext-card-footer"><a class="ext-dl-btn" href="${esc(e.url)}">Download .lex</a></div>` : ""}
</div>`;
}

/** "2026-12-09" -> "Dec 9, 2026" (dateFormat "mmm d, yyyy" of the current site) */
export function fmtDate(iso) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
	if (!m) return "";
	const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parseInt(m[2], 10) - 1];
	return `${mon} ${parseInt(m[3], 10)}, ${m[1]}`;
}

async function pageIndex() {
	document.title = "Downloads";
	const [core, lucli, exts] = await Promise.all([data("core.json"), data("lucli.json").catch(() => null), data("extensions.json").catch(() => null)]);
	const t = tracks(core.versions.map((e) => e.v));
	let cards = "";
	if (t.lts) cards += trackCard(t.lts, "lts", core);
	if (t.stable) cards += trackCard(t.stable, "stable", core);
	for (const e of t.edge) cards += trackCard(e, "edge", core);
	const list = exts?.extensions ?? [];
	app.innerHTML = `<section class="tracks-section">
	<h2 class="section-title">Lucee Server</h2>
	<div class="tracks-grid">${cards}</div>
	<p class="text-muted text-small mt-4">Also available via
		<a href="https://mvnrepository.com/artifact/org.lucee/lucee" target="_blank">Maven Central</a> &middot;
		<a href="https://www.forgebox.io/view/lucee" target="_blank">CommandBox / ForgeBox</a> &middot;
		<a href="https://docs.lucee.org/recipes/docker.html" target="_blank">Docker setup guide</a> &middot;
		<a href="/versions.cfm">All releases</a> &middot;
		<a href="/versions.cfm?track=all&amp;type=snapshot">All snapshots</a></p>
</section>
<hr class="section-divider">
${lucli ? lucliSection(lucli) : ""}
<section class="extensions-section" id="extensions">
	<div class="ext-section-header">
		<h2 class="section-title" style="margin-bottom:0;">Extensions</h2>
		<div class="ext-search-wrap"><input type="search" id="ext-search" class="ext-search" placeholder="Search extensions…" autocomplete="off"></div>
	</div>
	<p class="text-muted text-small" style="margin-bottom:24px;">Extensions add functionality to Lucee — datasource drivers, cache providers, document processing, scripting languages, and more. Each extension is a self-contained <code>.lex</code> package that Lucee installs and manages automatically. Click an extension to see versions and installation instructions.</p>
	${list.length ? `<p class="text-muted text-small" id="ext-no-results" style="display:none;">No extensions match your search.</p><div class="ext-grid" id="ext-grid">${list.map(extensionCard).join("")}</div>`
		: `<p class="text-muted">Could not load extensions — please try again later.</p>`}
	<p class="text-muted text-small mt-4">Extension updates and changelogs are posted in the <a href="https://dev.lucee.org/c/hacking/extensions/5" target="_blank">Extensions forum category</a>.</p>
</section>`;
	copyButtons(app);
	const grid = document.getElementById("ext-grid");
	grid?.addEventListener("click", (ev) => {
		if (ev.target.closest("a")) return;
		const card = ev.target.closest(".ext-card");
		if (card) location.href = card.dataset.href;
	});
	grid?.addEventListener("keydown", (ev) => {
		const card = ev.target.closest(".ext-card");
		if (card && ev.key === "Enter") location.href = card.dataset.href;
	});
	const input = document.getElementById("ext-search"), noRes = document.getElementById("ext-no-results");
	input?.addEventListener("input", () => {
		const q = input.value.trim().toLowerCase();
		let visible = 0;
		grid.querySelectorAll(".ext-card").forEach((c) => { const ok = !q || c.dataset.name.includes(q); c.style.display = ok ? "" : "none"; if (ok) visible++; });
		noRes.style.display = q && !visible ? "" : "none";
	});
	if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}

// ── versions ──────────────────────────────────────────────────────────

async function pageVersions() {
	const core = await data("core.json");
	const all = core.versions.map((e) => e.v);
	const typeFilter = (params.get("type") ?? "").toLowerCase();
	const r = versionGroups(all, { track: params.get("track"), type: typeFilter, minor: params.get("minor") });
	document.title = r.title + " — Lucee Downloads";
	let heading = esc(r.title);
	if (r.groups.length === 1) {
		const vs = r.groups[0].versions;
		heading += ` ${esc(r.groups[0].minor)} (${esc(baseVersion(vs[vs.length - 1]))} &mdash; ${esc(baseVersion(vs[0]))})`;
	}
	if (r.badge) heading += ` <span class="track-badge ${r.badge}" style="font-size:13px;vertical-align:middle;">${r.badge.toUpperCase()}</span>`;
	const PER = 10;
	const row = (v, hidden) => {
		const t = versionType(v), entry = findCore(core, v) ?? { v };
		return `<tr${hidden ? ' class="ver-lazy" style="display:none"' : ""}><td><strong>${esc(baseVersion(v))}</strong></td><td><span class="version-type-badge ${t}">${esc(TYPE_LABELS[t] ?? t)}</span></td><td>${hidden ? "" : versionLinksHtml(entry)}</td></tr>`;
	};
	const groups = r.groups.map((g) => `<div class="version-group">
	<div class="version-group-title">${esc(g.minor)}.x ${g.kind ? `<span class="track-badge ${g.kind}">${g.kind.toUpperCase()}</span>` : ""}</div>
	<table class="versions-table"><thead><tr><th>Version</th><th>Type</th><th>Downloads</th></tr></thead>
	<tbody>${g.versions.map((v, i) => row(v, i >= PER)).join("")}</tbody></table>
	${g.versions.length > PER ? `<button class="show-more-versions" data-minor="${esc(g.minor)}">Show more versions (${g.versions.length - PER} remaining)</button>` : ""}
</div>`).join("");
	app.innerHTML = `<div class="page-header"><div class="breadcrumb"><a href="/">Downloads</a> › Lucee Server</div><h1>${heading}</h1></div>
${all.length ? groups : `<p class="text-muted">Could not load versions — please try again later.</p>`}
${typeFilter === "snapshot" ? `<div class="notice" style="margin-top:24px;"><strong>Snapshots are temporary.</strong> Snapshot builds are only guaranteed to remain available for <strong>90&nbsp;days</strong> after they are published. Any URL referencing a snapshot may stop working once that build is purged from the repository. Use snapshots only for testing and short-term evaluation — do not link to, or depend on, a snapshot download over the long term. For anything lasting, use a <a href="/versions.cfm">stable release</a>.</div>` : ""}
<p class="text-muted text-small mt-4">Release announcements and changelogs: <a href="https://dev.lucee.org/c/news/release/8" target="_blank">Lucee Forum — Releases</a></p>
<p class="text-muted text-small" style="margin-top:8px;"><a href="/">← Back to Downloads</a></p>`;
	app.querySelectorAll(".show-more-versions").forEach((btn) => btn.addEventListener("click", () => {
		const lazy = [...btn.previousElementSibling.querySelectorAll("tr.ver-lazy")].filter((tr) => tr.style.display === "none").slice(0, PER);
		for (const tr of lazy) {
			tr.style.display = "";
			const v = tr.querySelector("strong").textContent;
			const full = (r.groups.find((g) => g.minor === btn.dataset.minor)?.versions ?? []).find((x) => baseVersion(x) === v) ?? v;
			tr.cells[2].innerHTML = versionLinksHtml(findCore(core, full) ?? { v: full });
		}
		const left = [...btn.previousElementSibling.querySelectorAll("tr.ver-lazy")].filter((tr) => tr.style.display === "none").length;
		if (left) btn.textContent = `Show more versions (${left} remaining)`; else btn.remove();
	}));
}

// ── extension ─────────────────────────────────────────────────────────

async function pageExtension() {
	const g = params.get("groupId") || "org.lucee", a = params.get("artifactId") || "";
	if (!a || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(g)) { location.replace("/"); return; }
	const d = await data(`extensions/${g}/${a}.json`).catch(() => null);
	const name = d?.name || artifactDisplayName(a);
	document.title = `${artifactDisplayName(a)} Extension — Lucee Downloads`;
	if (!d) {
		app.innerHTML = `<div class="ext-detail-header"><div class="breadcrumb"><a href="/">Downloads</a> › <a href="/#extensions">Extensions</a></div><h1>${esc(name)}</h1><code class="maven-coords">${esc(g)}:${esc(a)}</code></div><p class="text-muted">No versions found for this extension.</p>`;
		return;
	}
	const versions = d.versions ?? [];
	const snip = versions.find((e) => e.t === "release")?.v ?? versions[0]?.v ?? "";
	const id = esc(a);
	const install = snip ? `<div class="install-section">
	<h2 class="section-title">Installation</h2>
	<p class="text-muted text-small" style="margin-bottom:16px;">Declare the extension in your configuration and Lucee will download and install it automatically on startup. Choose the method that fits your setup — <strong>.CFConfig.json</strong> is recommended for version-controlled deployments, the <strong>environment variable</strong> works well for Docker and cloud environments. You can also install manually by dropping the <code>.lex</code> file into <code>/lucee-server/deploy/</code> or through the Lucee Administrator under <em>Extension &rsaquo; Applications</em>.</p>
	<div class="install-tabs">
		<input type="radio" name="itab-${id}" id="itab-cfg" checked><input type="radio" name="itab-${id}" id="itab-env">
		<div class="install-tab-bar"><label for="itab-cfg">.CFConfig.json</label><label for="itab-env">Environment variable</label></div>
		<div class="install-panel" id="panel-cfg"><div class="install-col-grid">
			<div><div class="install-col-label">Lucee 8+</div><div class="code-block"><button class="copy-btn" data-copy="cfg8-${id}">Copy</button><pre id="cfg8-${id}">{
  "extensions": [
    {
      "maven": "${esc(g)}:${esc(a)}:${esc(snip)}"
    }
  ]
}</pre></div></div>
			<div><div class="install-col-label">Lucee 7 and older</div><div class="code-block"><button class="copy-btn" data-copy="cfg7-${id}">Copy</button><pre id="cfg7-${id}">{
  "extensions": [
    {
      ${d.id ? `"id": "${esc(d.id)}",\n      ` : ""}"name": "${esc(name)}",
      "version": "${esc(snip)}"
    }
  ]
}</pre></div></div>
		</div>
		<p class="text-muted text-small" style="margin-top:10px;">More options including <code>resource</code> for local files or custom URLs: <a href="https://docs.lucee.org/recipes/extension-installation.html#cfconfig-json" target="_blank">Extension Installation docs</a></p></div>
		<div class="install-panel" id="panel-env"><div class="install-col-grid">
			<div><div class="install-col-label">Lucee 8+</div><div class="code-block"><button class="copy-btn" data-copy="env8-${id}">Copy</button><pre id="env8-${id}">export LUCEE_EXTENSIONS="${esc(g)}:${esc(a)}:${esc(snip)}"</pre></div></div>
			<div><div class="install-col-label">Lucee 7 and older</div><div class="code-block"><button class="copy-btn" data-copy="env7-${id}">Copy</button><pre id="env7-${id}">export LUCEE_EXTENSIONS="${esc(d.id || a)};version=${esc(snip)};"</pre></div></div>
		</div></div>
	</div>
</div>` : "";
	const headerMinCore = extensionMinCore(d);
	const groupsMeta = [["release", "Releases"], ["rc", "Release Candidates"], ["beta", "Betas"], ["snapshot", "Snapshots"], ["alpha", "Alpha"]];
	const PREVIEW = 5;
	const tables = groupsMeta.map(([t, label]) => {
		const list = versions.filter((e) => e.t === t);
		if (!list.length) return "";
		const rows = list.map((e, i) => {
			const minCore = versionMinCore(d, e);
			return `<tr${i >= PREVIEW ? ' class="ver-hidden" style="display:none"' : ""}><td><strong>${esc(e.v)}</strong></td><td class="text-muted">${e.d ? esc(fmtDate(e.d)) : "—"}</td><td class="text-muted">${minCore ? esc(minCore) + "+" : "—"}</td><td><div class="dl-links">${lexLink(extensionLexUrl(g, a, e))}</div></td></tr>`;
		}).join("");
		return `<div class="version-group"><div class="version-group-title">${label} <span class="version-type-badge ${t}">${t.toUpperCase()}</span></div>
	<table class="versions-table"><thead><tr><th>Version</th><th>Released</th><th>Requires Lucee</th><th>Download</th></tr></thead><tbody>${rows}</tbody></table>
	${list.length > PREVIEW ? `<button class="show-more-versions show-all">Show all ${list.length} versions</button>` : ""}</div>`;
	}).join("");
	app.innerHTML = `<div class="ext-detail-header">
	<div class="breadcrumb"><a href="/">Downloads</a> › <a href="/#extensions">Extensions</a></div>
	<div class="ext-detail-title-row">${d.image ? `<img class="ext-detail-logo" style="background:white" src="${esc(d.image)}" alt="${esc(name)} logo">` : ""}<div><h1>${esc(name)}</h1><code class="maven-coords">${esc(g)}:${esc(a)}</code></div></div>
	${d.description ? `<p class="ext-detail-desc">${esc(d.description)}</p>` : ""}
	${headerMinCore || d.id ? `<div class="ext-detail-meta-row">${headerMinCore ? `<span class="ext-meta-chip"><span class="ext-meta-label">Requires Lucee</span><strong>${esc(headerMinCore)}+</strong></span>` : ""}${d.id ? `<span class="ext-meta-chip text-muted text-small"><span class="ext-meta-label">ID</span>${esc(d.id)}</span>` : ""}</div>` : ""}
</div>
${install}
${versions.length ? tables : `<p class="text-muted">No versions found for this extension.</p>`}
<p class="text-muted text-small" style="margin-top:8px;"><a href="/#extensions">← Back to Extensions</a></p>`;
	copyButtons(app);
	app.querySelectorAll(".show-all").forEach((btn) => btn.addEventListener("click", () => {
		btn.previousElementSibling.querySelectorAll("tr.ver-hidden").forEach((tr) => { tr.style.display = ""; });
		btn.remove();
	}));
}

// ── changelog ─────────────────────────────────────────────────────────

async function pageChangelog() {
	const ver = (params.get("version") ?? "").trim();
	if (!ver) { location.replace("/versions.cfm"); return; }
	const core = await data("core.json");
	const minor = minorOf(ver);
	const tickets = minor ? (await data(`changelog/${minor}.json`).catch(() => ({ tickets: [] }))).tickets : [];
	const cl = changelogFor(core.versions.map((e) => e.v), tickets, ver);
	const base = baseVersion(ver), t = versionType(ver);
	document.title = `Changelog ${base} — Lucee Downloads`;
	const md = changelogMarkdown(ver, cl);
	app.innerHTML = `<div class="page-header">
	<div class="breadcrumb"><a href="/">Downloads</a> › <a href="/versions.cfm">Lucee Server</a> › Changelog</div>
	<h1>Changelog ${esc(base)} <span class="version-type-badge ${t}" style="vertical-align:middle;">${esc(TYPE_LABELS[t] ?? t)}</span></h1>
	${cl.from ? `<p class="text-muted text-small">Changes since ${esc(baseVersion(cl.from))}.</p>` : ""}
</div>
${!cl.tickets.length ? `<p class="text-muted">No changelog entries found for this version.</p>` : `<div class="version-group">
	<div class="version-group-title">${cl.tickets.length} change${cl.tickets.length === 1 ? "" : "s"}</div>
	<div class="ai-actions"><span class="text-muted text-small">Feed this changelog to an AI:</span>
		<button type="button" class="btn-ai" id="ai-copy">Copy</button>
		<button type="button" class="btn-ai" id="ai-download">Download .md</button></div>
	<table class="versions-table"><thead><tr><th>Ticket</th><th>Type</th><th>Summary</th><th class="nowrap">Fixed in</th></tr></thead><tbody>
	${cl.tickets.map((x) => `<tr><td class="nowrap"><a href="${esc(JIRA_BROWSE + x.key)}" target="_blank" rel="noopener"><strong>${esc(x.key)}</strong></a></td><td class="text-muted">${esc(x.type)}</td><td>${esc(x.summary)}</td><td class="text-muted text-small nowrap">${esc(x.fixVersions[0] ?? "—")}</td></tr>`).join("")}
	</tbody></table></div>`}
<p class="text-muted text-small mt-4">Release announcements: <a href="https://dev.lucee.org/c/news/release/8" target="_blank">Lucee Forum — Releases</a></p>
<p class="text-muted text-small" style="margin-top:8px;"><a href="/versions.cfm">← Back to versions</a></p>`;
	const copy = document.getElementById("ai-copy"), dl = document.getElementById("ai-download");
	copy?.addEventListener("click", () => navigator.clipboard?.writeText(md).then(() => {
		copy.textContent = "Copied!"; copy.classList.add("copied");
		setTimeout(() => { copy.textContent = "Copy"; copy.classList.remove("copied"); }, 2000);
	}));
	dl?.addEventListener("click", () => {
		const url = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
		const el = Object.assign(document.createElement("a"), { href: url, download: `lucee-${base}-changelog.md` });
		document.body.appendChild(el); el.click(); el.remove(); URL.revokeObjectURL(url);
	});
}

// ── LuCLI ─────────────────────────────────────────────────────────────

async function pageLucli() {
	document.title = "LuCLI — Lucee Downloads";
	const lucli = await data("lucli.json").catch(() => null);
	const rel = lucli?.releases?.find((r) => r.version === lucli.latestRelease);
	const head = `<div class="page-header"><div class="breadcrumb"><a href="/">Downloads</a> › LuCLI</div>
	<h1>LuCLI <span class="track-badge cli" style="font-size:13px;vertical-align:middle;">CLI</span></h1>
	<p class="lucli-intro" style="margin-top:8px;">The Lucee command line: run CFML scripts and start a Lucee server for any project folder with a single command. Works with Lucee 6.2 and later and needs Java 21 or newer. <a href="${esc(LUCLI_SITE)}docs/" target="_blank">Documentation</a></p></div>`;
	if (!rel) {
		app.innerHTML = head + `<p class="text-muted">The LuCLI downloads could not be loaded &mdash; please try again later or visit <a href="${esc(LUCLI_SITE)}" target="_blank">lucli.dev</a>.</p>`;
		return;
	}
	const links = (r) => `<div class="dl-links">${lucliLinks(r).map((l) => `<a href="${esc(l.url)}" class="has-tooltip" data-tooltip="${esc(LUCLI_INFO[l.key])}">${esc(l.label)}</a>`).join("")}</div>`;
	const snapLinks = (v) => `<div class="dl-links">${lucliSnapshotLinks(v).map((l) => `<a href="${esc(l.url)}">${esc(l.label)}</a>`).join("")}</div>`;
	const code = (prefix, c, style = "") => `<div class="code-block"${style}><button class="copy-btn" data-copy="${prefix}-${c.id}">Copy</button><pre id="${prefix}-${c.id}">${esc(c.cmd)}</pre></div>`;
	const MAX_SNAPSHOTS = 15;
	const snaps = (lucli.snapshots ?? []).map((s) => s.version).filter((v) => v !== lucli.latestSnapshot).slice(0, MAX_SNAPSHOTS);
	app.innerHTML = head + `<div class="lucli-block"><h2>Latest release ${esc(rel.version)}</h2><div class="dl-links-wrap"><table class="versions-table"><tbody>
	<tr><td><strong>${esc(rel.version)}</strong></td><td><span class="version-type-badge release">Release</span></td><td>${links(rel)}</td></tr></tbody></table></div></div>
<div class="lucli-block lucli-install" id="install"><h2>Install</h2>
	${lucliInstallCommands().map((c) => `<div class="dl-group-label">${esc(c.label)}</div>${code("lucli-cmd", c)}`).join("")}
	<div class="dl-group-label" style="margin-top:20px;">Pin version ${esc(rel.version)}</div>
	${lucliInstallCommands(rel.version).filter((c) => ["sh", "ps", "docker"].includes(c.id)).map((c) => `<div class="lucli-more-label">${esc(c.label)}</div>${code("lucli-pin", c, ' style="margin-top:6px;margin-bottom:10px;"')}`).join("")}
	<p class="text-muted text-small">Replace the version number to install a different release.</p></div>
<div class="lucli-block" id="releases"><h2>All releases</h2><table class="versions-table"><thead><tr><th>Version</th><th>Type</th><th>Downloads</th></tr></thead><tbody>
	${lucli.releases.filter(lucliHasDownloads).map((r) => `<tr><td><strong>${esc(r.version)}</strong></td><td>${r.prerelease ? '<span class="version-type-badge beta">Pre-release</span>' : '<span class="version-type-badge release">Release</span>'}</td><td>${links(r)}</td></tr>`).join("")}
	</tbody></table></div>
${lucli.latestSnapshot ? `<div class="lucli-block" id="snapshots"><h2>Snapshots</h2>
	<div class="notice"><strong>Snapshots are temporary.</strong> Snapshot builds are previews of the next version, published automatically with every change. They can be removed at any time and may be unstable &mdash; use them for testing only, and use a <a href="#releases">release</a> for anything lasting.</div>
	<table class="versions-table" style="margin-top:16px;"><thead><tr><th>Version</th><th>Type</th><th>Downloads</th></tr></thead><tbody>
	<tr><td><strong>${esc(lucli.latestSnapshot)}</strong></td><td><span class="version-type-badge snapshot">Latest snapshot</span></td><td>${snapLinks("")}</td></tr>
	${snaps.map((v) => `<tr><td><strong>${esc(v)}</strong></td><td><span class="version-type-badge snapshot">Snapshot</span></td><td>${snapLinks(v)}</td></tr>`).join("")}
	</tbody></table></div>` : ""}
<p class="text-muted text-small" style="margin-top:8px;"><a href="/">← Back to Downloads</a></p>`;
	copyButtons(app);
	if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
}

const PAGES = { index: pageIndex, versions: pageVersions, extension: pageExtension, changelog: pageChangelog, lucli: pageLucli };
const page = PAGES[document.body.dataset.page];
if (page) page().catch((e) => { console.error(e); fail("Could not load the download data — please try again later."); });
