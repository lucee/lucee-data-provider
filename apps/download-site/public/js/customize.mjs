// Interactive Lucee 9 custom lucee.jar builder UI (/customize).
// Shares recipe, preset, and permalink logic with the Worker via /js/customize-lib.mjs.

import { esc, versionType, compareFull, baseVersion } from "./lib.mjs";
import {
	PRESETS,
	MAX_EXTENSIONS,
	isLucee9Version,
	resolveCoreEntry,
	resolveExtensionRef,
	parseExtParam,
	sortExtensions,
	buildPinnedQuery,
	buildPermalink,
	buildRollingPermalink,
	buildCfConfigSnippet,
	buildCurlSnippet
} from "./customize-lib.mjs";

const app = document.getElementById("app");
const detailCache = new Map();

async function fetchJson(path) {
	const res = await fetch(path);
	if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
	return res.json();
}

async function loadExtensionDetail(groupId, artifactId) {
	const key = `${groupId}:${artifactId}`;
	if (detailCache.has(key)) return detailCache.get(key);
	const data = await fetchJson(`/data/extensions/${encodeURIComponent(groupId)}/${encodeURIComponent(artifactId)}.json`).catch(() => ({ versions: [] }));
	detailCache.set(key, data);
	return data;
}

function pickDefaultExtVersion(detail, catalogEntry, allowPrerelease) {
	const versions = (detail?.versions ?? []).slice().sort((a, b) => compareFull(b.v, a.v));
	if (!versions.length) return catalogEntry?.latest ?? "";
	const finals = versions.filter((e) => versionType(e.v) === "release");
	if (finals.length) return finals[0].v;
	if (allowPrerelease) {
		const nonSnap = versions.filter((e) => versionType(e.v) !== "snapshot");
		return (nonSnap[0] ?? versions[0]).v;
	}
	return versions[0].v;
}

function visibleExtVersions(detail, catalogEntry, allowPrerelease, pinnedVersion) {
	const versions = (detail?.versions ?? []).slice().sort((a, b) => compareFull(b.v, a.v));
	if (!versions.length) return catalogEntry?.latest ? [catalogEntry.latest] : [];
	const filtered = allowPrerelease ? versions : versions.filter((e) => versionType(e.v) === "release" || e.v === pinnedVersion);
	const list = (filtered.length ? filtered : versions.slice(0, 1)).map((e) => e.v);
	if (pinnedVersion && !list.includes(pinnedVersion)) list.unshift(pinnedVersion);
	return list;
}

function copyText(text, btn) {
	navigator.clipboard?.writeText(text).then(() => {
		const orig = btn.textContent;
		btn.textContent = "Copied";
		btn.classList.add("copied");
		setTimeout(() => { btn.textContent = orig; btn.classList.remove("copied"); }, 1400);
	});
}

async function init() {
	let coreData, extIndex;
	try {
		[coreData, extIndex] = await Promise.all([
			fetchJson("/data/core.json"),
			fetchJson("/data/extensions.json")
		]);
	} catch (err) {
		app.innerHTML = `<p class="text-muted">Could not load the Lucee 9 catalog (${esc(err.message)}).</p>`;
		return;
	}

	const all9 = (coreData.versions ?? [])
		.filter((e) => isLucee9Version(e.v))
		.sort((a, b) => compareFull(b.v, a.v));

	if (!all9.length) {
		app.innerHTML = `<div class="breadcrumb"><a href="/">Downloads</a> &rsaquo; Custom Lucee 9 JAR</div><h1>Custom Lucee 9 JAR Builder</h1><p class="text-muted">No Lucee 9.0 builds are listed in the catalog yet.</p>`;
		return;
	}

	const catalog = (extIndex.extensions ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
	const params = new URLSearchParams(location.search);
	const hasFinal9 = all9.some((e) => versionType(e.v) === "release");

	const state = {
		allowPrerelease: params.get("prerelease") === "1" || params.get("prerelease") === "true" || !hasFinal9,
		coreVersion: "",
		preset: (params.get("preset") ?? "").trim().toLowerCase(),
		search: "",
		onlySelected: false,
		// Map<"g:a", { groupId, artifactId, name, version }>
		selected: new Map()
	};

	const coreRes = resolveCoreEntry(coreData, params.get("core") ?? "9.0", state.allowPrerelease);
	state.coreVersion = coreRes.entry ? coreRes.entry.v : all9[0].v;

	// Hydrate initial selection from ?preset= and/or ?ext=
	const initialRefs = [];
	if (state.preset && PRESETS[state.preset]) {
		for (const coord of PRESETS[state.preset].extensions) initialRefs.push({ ref: coord, version: "" });
	}
	const parsed = parseExtParam(params.get("ext") ?? "");
	if (!parsed.error) {
		for (const item of parsed.items) initialRefs.push(item);
	}
	// If no query params were supplied, start on the "web" preset so users see a useful default
	if (!params.has("preset") && !params.has("ext")) {
		state.preset = "web";
		for (const coord of PRESETS.web.extensions) initialRefs.push({ ref: coord, version: "" });
	}

	await Promise.all(initialRefs.map(async (item) => {
		const cat = resolveExtensionRef(item.ref, catalog);
		if (!cat) return;
		const detail = await loadExtensionDetail(cat.g, cat.a);
		const ver = item.version || pickDefaultExtVersion(detail, cat, state.allowPrerelease);
		if (ver && versionType(ver) !== "release") state.allowPrerelease = true;
		state.selected.set(`${cat.g}:${cat.a}`, {
			groupId: cat.g,
			artifactId: cat.a,
			name: cat.name,
			version: ver
		});
	}));

	function selectedList() {
		return sortExtensions([...state.selected.values()]);
	}

	function effectivePrerelease() {
		if (state.allowPrerelease) return true;
		return selectedList().some((e) => versionType(e.version) !== "release")
			|| versionType(state.coreVersion) === "snapshot";
	}

	function syncUrl() {
		const list = selectedList();
		const q = buildPinnedQuery({
			core: state.coreVersion,
			extensions: list,
			prerelease: effectivePrerelease()
		});
		const next = `${location.pathname}?${q}`;
		if (location.pathname + location.search !== next) {
			history.replaceState(null, "", next);
		}
	}

	function coreOptions() {
		const list = state.allowPrerelease
			? all9
			: all9.filter((e) => versionType(e.v) === "release" || e.v === state.coreVersion);
		return list.length ? list : all9;
	}

	function render() {
		syncUrl();
		const list = selectedList();
		const pre = effectivePrerelease();
		const origin = location.origin;
		const pinnedQuery = buildPinnedQuery({ core: state.coreVersion, extensions: list, prerelease: pre });
		const jarUrl = `${origin}/api/custom-jar?${pinnedQuery}`;
		const shaUrl = `${origin}/api/custom-jar.sha256?${pinnedQuery}`;
		const pinnedPermalink = buildPermalink(origin, { core: state.coreVersion, extensions: list, prerelease: pre });
		const coreMinor = baseVersion(state.coreVersion).split(".").slice(0, 2).join(".") || "9.0";
		const rollingPermalink = buildRollingPermalink(origin, {
			coreMinor,
			preset: state.preset,
			extensions: list,
			prerelease: pre
		});
		const cfConfig = buildCfConfigSnippet(list);
		const curlCmd = buildCurlSnippet(origin, { core: state.coreVersion, extensions: list, prerelease: pre });

		const qLower = state.search.trim().toLowerCase();
		const visibleCatalog = catalog.filter((e) => {
			const key = `${e.g}:${e.a}`;
			if (state.onlySelected && !state.selected.has(key)) return false;
			if (!qLower) return true;
			return e.name.toLowerCase().includes(qLower)
				|| e.a.toLowerCase().includes(qLower)
				|| e.g.toLowerCase().includes(qLower);
		});

		app.innerHTML = `
<div class="customizer-header">
	<div class="breadcrumb"><a href="/">Downloads</a> &rsaquo; Custom Lucee 9 JAR</div>
	<h1>Custom Lucee 9 JAR Builder</h1>
	<p class="text-muted">Build a single <code>lucee.jar</code> with your chosen extensions bundled inside, <code>Require-Extension</code> updated in <code>META-INF/MANIFEST.MF</code>, and a reproducible permalink cached on the CDN.</p>
</div>

<div class="customizer-grid">
	<div class="customizer-controls">
		<section class="customizer-card">
			<h2 class="customizer-card-title">1. Lucee 9 Core Version</h2>
			<div class="customizer-core-row">
				<label class="sr-only" for="core-select">Core version</label>
				<select id="core-select" class="customizer-select">
					${coreOptions().map((e) => `<option value="${esc(e.v)}"${e.v === state.coreVersion ? " selected" : ""}>${esc(e.v)}${e.d ? " (" + esc(e.d) + ")" : ""}</option>`).join("")}
				</select>
				<label class="customizer-check">
					<input type="checkbox" id="prerelease-toggle"${state.allowPrerelease ? " checked" : ""}>
					<span>Include RC / Beta / Alpha / Snapshot versions</span>
				</label>
			</div>
			${!hasFinal9 ? '<p class="text-muted text-small" style="margin-top:8px;">Lucee 9.0 is currently in pre-release; pre-release versions are shown automatically.</p>' : ""}
		</section>

		<section class="customizer-card">
			<h2 class="customizer-card-title">2. Presets</h2>
			<div class="preset-row">
				${Object.values(PRESETS).map((p) => `
				<button type="button" class="preset-btn${state.preset === p.id ? " active" : ""}" data-preset="${esc(p.id)}">
					<strong>${esc(p.label)}</strong>
					<span>${esc(p.extensions.length === 0 ? "Core only" : p.extensions.length + " extensions")}</span>
				</button>`).join("")}
			</div>
			${state.preset && PRESETS[state.preset] ? `<p class="text-muted text-small" style="margin-top:8px;">${esc(PRESETS[state.preset].description)}</p>` : ""}
		</section>

		<section class="customizer-card">
			<div class="customizer-ext-head">
				<h2 class="customizer-card-title" style="margin:0;">3. Extensions <span class="text-muted text-small">(${list.length} / ${MAX_EXTENSIONS} selected)</span></h2>
				<label class="customizer-check">
					<input type="checkbox" id="only-selected-toggle"${state.onlySelected ? " checked" : ""}>
					<span>Selected only</span>
				</label>
			</div>
			<div class="customizer-search-row">
				<input type="search" id="ext-search" class="customizer-input" placeholder="Filter extensions by name or artifactId…" value="${esc(state.search)}">
				${list.length ? '<button type="button" class="btn-secondary" id="clear-ext-btn">Clear all</button>' : ""}
			</div>
			<div class="customizer-ext-list">
				${visibleCatalog.map((e) => {
					const key = `${e.g}:${e.a}`;
					const sel = state.selected.get(key);
					const detail = detailCache.get(key);
					const versions = sel ? visibleExtVersions(detail, e, state.allowPrerelease, sel.version) : [];
					return `<div class="customizer-ext-row${sel ? " selected" : ""}">
						<label class="customizer-ext-label">
							<input type="checkbox" class="ext-checkbox" data-key="${esc(key)}"${sel ? " checked" : ""}${!sel && list.length >= MAX_EXTENSIONS ? " disabled" : ""}>
							<span class="customizer-ext-info">
								<strong>${esc(e.name)}</strong>
								<code>${esc(e.g)}:${esc(e.a)}</code>
							</span>
						</label>
						${sel ? `<select class="customizer-ver-select" data-key="${esc(key)}" aria-label="Version for ${esc(e.name)}">
							${versions.map((v) => `<option value="${esc(v)}"${v === sel.version ? " selected" : ""}>${esc(v)}</option>`).join("")}
						</select>` : `<span class="text-muted text-small">${esc(e.latest || "")}</span>`}
					</div>`;
				}).join("") || '<p class="text-muted text-small" style="padding:12px;">No matching extensions.</p>'}
			</div>
		</section>
	</div>

	<aside class="customizer-summary">
		<div class="customizer-card sticky-card">
			<h2 class="customizer-card-title">Your Custom JAR</h2>
			<p class="text-small"><strong>Core:</strong> <code>${esc(state.coreVersion)}</code><br>
			<strong>Bundled extensions:</strong> ${list.length}</p>

			<div class="customizer-actions">
				<a class="btn-dl primary customizer-download-btn" href="${esc(jarUrl)}">Download custom lucee.jar</a>
				<a class="btn-secondary" href="${esc(shaUrl)}">Download .sha256</a>
			</div>

			<div class="customizer-manifest-note">
				<strong>What this JAR changes:</strong>
				<ul>
					<li><code>META-INF/MANIFEST.MF</code> &rarr; sets <code>Require-Extension</code>${list.length ? " and <code>Extensions-Config-Only: false</code>" : " (empty)"} + <code>Lucee-Custom-Recipe</code> / <code>Lucee-Custom-Permalink</code>.</li>
					<li><code>extensions/</code> &rarr; bundles ${list.length} <code>.lex</code> file(s) without recompression + <code>extensions/.index</code>.</li>
					<li>Startup installs bundled extensions automatically unless overridden with <code>LUCEE_EXTENSIONS_CONFIG_ONLY=true</code>.</li>
				</ul>
			</div>

			<div class="customizer-field">
				<div class="customizer-field-label">Pinned permalink (reproducible)</div>
				<div class="code-block">
					<button type="button" class="copy-btn" data-copy-text="${esc(pinnedPermalink)}">Copy</button>
					<pre>${esc(pinnedPermalink)}</pre>
				</div>
			</div>

			<div class="customizer-field">
				<div class="customizer-field-label">Rolling permalink (latest versions)</div>
				<div class="code-block">
					<button type="button" class="copy-btn" data-copy-text="${esc(rollingPermalink)}">Copy</button>
					<pre>${esc(rollingPermalink)}</pre>
				</div>
			</div>

			<details class="customizer-details">
				<summary>Scriptable equivalents (CLI &amp; .CFConfig.json)</summary>
				<div class="customizer-field">
					<div class="customizer-field-label">curl + SHA-256 verification</div>
					<div class="code-block">
						<button type="button" class="copy-btn" data-copy-text="${esc(curlCmd)}">Copy</button>
						<pre>${esc(curlCmd)}</pre>
					</div>
				</div>
				<div class="customizer-field">
					<div class="customizer-field-label">.CFConfig.json (no custom JAR needed)</div>
					<div class="code-block">
						<button type="button" class="copy-btn" data-copy-text="${esc(cfConfig)}">Copy</button>
						<pre>${esc(cfConfig)}</pre>
					</div>
				</div>
			</details>
		</div>
	</aside>
</div>`;

		bindEvents();
	}

	function bindEvents() {
		document.getElementById("core-select")?.addEventListener("change", (ev) => {
			state.coreVersion = ev.target.value;
			render();
		});

		document.getElementById("prerelease-toggle")?.addEventListener("change", (ev) => {
			state.allowPrerelease = ev.target.checked;
			render();
		});

		document.getElementById("only-selected-toggle")?.addEventListener("change", (ev) => {
			state.onlySelected = ev.target.checked;
			render();
		});

		const searchInput = document.getElementById("ext-search");
		if (searchInput) {
			searchInput.addEventListener("input", (ev) => {
				const pos = ev.target.selectionStart;
				state.search = ev.target.value;
				render();
				const nextInput = document.getElementById("ext-search");
				if (nextInput) {
					nextInput.focus();
					nextInput.setSelectionRange(pos, pos);
				}
			});
		}

		document.getElementById("clear-ext-btn")?.addEventListener("click", () => {
			state.preset = "minimal";
			state.selected.clear();
			render();
		});

		app.querySelectorAll(".preset-btn").forEach((btn) => {
			btn.addEventListener("click", async () => {
				const id = btn.dataset.preset;
				const preset = PRESETS[id];
				if (!preset) return;
				state.preset = id;
				state.selected.clear();
				await Promise.all(preset.extensions.map(async (coord) => {
					const cat = resolveExtensionRef(coord, catalog);
					if (!cat) return;
					const detail = await loadExtensionDetail(cat.g, cat.a);
					const ver = pickDefaultExtVersion(detail, cat, state.allowPrerelease);
					state.selected.set(`${cat.g}:${cat.a}`, {
						groupId: cat.g,
						artifactId: cat.a,
						name: cat.name,
						version: ver
					});
				}));
				render();
			});
		});

		app.querySelectorAll(".ext-checkbox").forEach((cb) => {
			cb.addEventListener("change", async (ev) => {
				const key = ev.target.dataset.key;
				state.preset = "";
				if (ev.target.checked) {
					const [g, a] = key.split(":");
					const cat = catalog.find((e) => e.g === g && e.a === a);
					if (!cat) return;
					const detail = await loadExtensionDetail(g, a);
					const ver = pickDefaultExtVersion(detail, cat, state.allowPrerelease);
					state.selected.set(key, { groupId: g, artifactId: a, name: cat.name, version: ver });
				} else {
					state.selected.delete(key);
				}
				render();
			});
		});

		app.querySelectorAll(".customizer-ver-select").forEach((sel) => {
			sel.addEventListener("change", (ev) => {
				const key = ev.target.dataset.key;
				const cur = state.selected.get(key);
				if (cur) {
					cur.version = ev.target.value;
					state.preset = "";
					render();
				}
			});
		});

		app.querySelectorAll("[data-copy-text]").forEach((btn) => {
			btn.addEventListener("click", () => copyText(btn.dataset.copyText, btn));
		});
	}

	render();
}

init();
