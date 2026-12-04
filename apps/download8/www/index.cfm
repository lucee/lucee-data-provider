<cfscript>
util = application.util;
start=getTickCount();

// LuCLI releases (cached, see Util.getLucliVersions). An empty struct hides the LuCLI section.
lucli        = util.getLucliVersions();
lucliRelease = isEmpty(lucli) ? {} : util.getLucliRelease(lucli);
lucliShow    = !isEmpty(lucliRelease);
// do not pin a page without the section in the HTML cache: the next request tries again
if (!lucliShow) request.skipHtmlCache = true;

// ── Config ──────────────────────────────────────────────────────────
LTS_MINOR   = "7.1";
GROUP_ID    = "org.lucee";
DOCKER_DOCS = "https://docs.lucee.org/recipes/docker.html";
FORUM_URL   = "https://dev.lucee.org/c/news/release/8";

// ── Load Lucee versions ──────────────────────────────────────────────
allVersions = util.getLuceeVersionsDetail();

// Group by minor → { hasRelease, hasBeta, latestRelease, latestBeta, versions[] }
minorMap = {};

for (ver in allVersions) {
	verType  = util.getType(ver);
	verMinor = util.getMinor(ver);
	if (!len(verMinor)) continue;
	
	if (verMinor=="7.2") continue;

	if (!structKeyExists(minorMap, verMinor)) {
		minorMap[verMinor] = {
			hasRelease:    false,
			hasBeta:       false,
			latestRelease: "",
			latestBeta:    "",
			versions:      []
		};
	}
	arrayAppend(minorMap[verMinor].versions, ver);

	if (verType == "release") {
		minorMap[verMinor].hasRelease = true;
		if (!len(minorMap[verMinor].latestRelease) || util.versionCompare(ver, minorMap[verMinor].latestRelease) > 0)
			minorMap[verMinor].latestRelease = ver;
	} else if (verType == "beta" || verType == "rc") {
		minorMap[verMinor].hasBeta = true;
		if (!len(minorMap[verMinor].latestBeta) || util.versionCompare(ver, minorMap[verMinor].latestBeta) > 0)
			minorMap[verMinor].latestBeta = ver;
	}
}

// Sort minors descending to find tracks
allMinors = structKeyArray(minorMap);
arraySort(allMinors, function(a,b) { return util.versionCompare(b,a); });

edgeMinors  = [];
stableMinor = "";

for (minor in allMinors) {
	minorInfo = minorMap[minor];
	if (minor == LTS_MINOR) continue;
	// Edge: has beta/RC releases but NO stable release yet — collect ALL such minors
	if (!minorInfo.hasRelease && minorInfo.hasBeta) {
		arrayAppend(edgeMinors, minor);
	} else if (minorInfo.hasRelease && !len(stableMinor)) {
		stableMinor = minor;
	}
}
// keep backwards-compat alias for versions.cfm track filter (uses first edge minor)
edgeMinor = arrayLen(edgeMinors) ? edgeMinors[1] : "";

// Build track structs: { minor, version, isRelease, links }
function buildTrack(minor, useLatest="release") {
	if (!structKeyExists(minorMap, minor)) return {};
	local.d   = minorMap[minor];
	local.ver = (useLatest == "beta") ? d.latestBeta : d.latestRelease;
	if (!len(local.ver)) return {};
	local.isRelease = (util.getType(local.ver) == "release");
	local.detail = util.getLuceeVersionsDetail(local.ver);
	// Start from GitHub installer/WAR defaults for releases, then let Maven / GitHub
	// core links override or fill in jar, light, lco and anything else they provide
	local.links = local.isRelease ? util.cdnLinks(local.ver) : {};
	for (local.k in local.detail) {
		if (local.k != "lastModified" && local.k != "pom" && len(local.detail[local.k])) {
			local.links[local.k] = local.detail[local.k];
		}
	}
	// express is a GitHub release asset for every non-snapshot version
	if (util.getType(local.ver) != "snapshot") local.links.express = util.expressUrl(local.ver);
	if (util.isGithubCoreVersion(local.ver)) {
		// 7.1+: core files, war and installers from the GitHub Release; anything not found
		// there keeps the Maven link built above, light is resolved by probing (see Util.lightUrl)
		local.gh = util.githubCoreLinks(local.ver);
		structAppend(local.links, local.gh, true);
		if (!structKeyExists(local.gh, "light") && len(local.links.jar ?: "")) {
			local.light = util.lightUrl(local.ver, local.links.jar);
			if (len(local.light)) local.links.light = local.light;
		}
	} else {
		// light comes from Maven next to the jar for the versions shown on the overview (6.2 / 7.0)
		if (len(local.links.jar ?: "")) local.links.light = reReplace(local.links.jar, "\.jar$", "-light.jar");
	}
	return { minor: minor, version: local.ver, isRelease: local.isRelease, links: local.links, sha256: util.githubChecksumLinks(local.links), detail: local.detail };
}

// small "SHA-256" link next to a download, only when its release has the checksum file
function shaLink(t, key) {
	local.u = (arguments.t.sha256 ?: {})[arguments.key] ?: "";
	if (!len(local.u)) return "";
	return ' <a class="sha256-link" href="' & encodeForHTMLAttribute(local.u) & '" title="SHA-256 checksum (sha256sum -c)">SHA-256</a>';
}

arraySort(edgeMinors, function(a,b) { return util.versionCompare(a,b); });

// Self-heal the overview cache. The signature captures the track classification, the latest
// version per track, and a link-schema version (bump TRACK_LINKS_VERSION whenever the download
// link logic changes — e.g. a source moves from CDN to GitHub). The cached tracks are reused
// only while the signature matches; otherwise they are rebuilt synchronously. This lets a new
// release OR a changed download source appear on the homepage on the next render, without a
// manual cache flush and without the full-page HTML cache ever pinning a stale classification.
TRACK_LINKS_VERSION = 6;
tracksSig = "v" & TRACK_LINKS_VERSION
	& "|lts="    & LTS_MINOR   & ":" & (structKeyExists(minorMap, LTS_MINOR)   ? (minorMap[LTS_MINOR].latestRelease   ?: "") : "")
	& "|stable=" & stableMinor & ":" & (len(stableMinor) && structKeyExists(minorMap, stableMinor) ? (minorMap[stableMinor].latestRelease ?: "") : "");
for (sigMinor in edgeMinors) tracksSig &= "|edge=" & sigMinor & ":" & (minorMap[sigMinor].latestBeta ?: "");

tracksCache = util.dlCacheGet("luceeOverviewTracks");

if (!isEmpty(tracksCache) && structKeyExists(tracksCache, "tracks") && (tracksCache.sig ?: "") == tracksSig) {
	tracks = tracksCache.tracks;
} else {
	tracks = {};
	if (structKeyExists(minorMap, LTS_MINOR) && minorMap[LTS_MINOR].hasRelease)
		tracks.lts    = buildTrack(LTS_MINOR, "release");
	if (len(stableMinor) && minorMap[stableMinor].hasRelease)
		tracks.stable = buildTrack(stableMinor, "release");
	tracks.edgeList = [];
	for (em in edgeMinors) {
		if (minorMap[em].hasBeta) arrayAppend(tracks.edgeList, buildTrack(em, "beta"));
	}
	util.dlCachePut("luceeOverviewTracks", { tracks: tracks, sig: tracksSig, cachedAt: now() });
}
// ── Load Extensions ──────────────────────────────────────────────────
function loadGroupExtensions(groupId) {
	local.result    = [];
	local.metaMapKey = "extMetaMap_" & groupId;
	try {
		local.artifacts = util.getLuceeExtension(groupId);
		local.metaMap   = util.dlCacheGet(local.metaMapKey);
		if (isEmpty(local.metaMap)) local.metaMap = {};

		arrayEach(local.artifacts, function(artifactId) {
			local.meta      = structKeyExists(metaMap, artifactId) ? metaMap[artifactId] : {};
			local.name      = local.meta.displayName   ?: "";
			local.image     = local.meta.image         ?: "";
			local.latestVer = local.meta.latestVersion ?: "";
			if (!len(local.name)) local.name = util.artifactDisplayName(artifactId);

			// metaMap.latestVersion is written once and never refreshed, so it goes stale as
			// new versions ship (overview stuck on an old version while the detail page moves
			// on). Derive it live from the (10-min SWR) version list instead, picking the
			// latest release so the card matches the detail page. Keep the metaMap value as a
			// fallback if the list is momentarily unavailable.
			local.verList = util.getLuceeExtension(groupId, artifactId);
			if (!arrayIsEmpty(local.verList)) local.latestVer = util.latestDisplayVersion(local.verList);

			// release date of the version shown on the card (download=false is enough and is
			// cached indefinitely — version metadata is immutable)
			local.latestModified = "";
			if (len(local.latestVer)) {
				try { local.latestModified = util.parseDate(util.getLuceeExtension(groupId, artifactId, local.latestVer, false).lastModified ?: ""); } catch(e) {}
			}

			if (isEmpty(local.meta)) {
				request.skipHtmlCache = true;
				thread action="run" name="cache-ext-#groupId#-#artifactId#" gid=groupId aid=artifactId mmkey=metaMapKey {
					local.entry = { displayName: util.artifactDisplayName(attributes.aid), image: "", latestVersion: "", cachedAt: now() };
					try {
						local.versions = util.getLuceeExtension(attributes.gid, attributes.aid);
						if (!arrayIsEmpty(local.versions)) {
							local.pickVer = local.versions[1];
							local.rawMeta = util.getLuceeExtension(attributes.gid, attributes.aid, local.pickVer, true);
							local.entry = {
								displayName:   len(local.rawMeta.metadata.name ?: "") ? local.rawMeta.metadata.name : util.artifactDisplayName(attributes.aid),
								image:         local.rawMeta.metadata.image ?: "",
								latestVersion: local.pickVer,
								cachedAt:      now()
							};
						}
					} catch(e) {}
					lock name="extMetaMap_#attributes.gid#" type="exclusive" timeout="10" {
						local.map = util.dlCacheGet(attributes.mmkey);
						if (isEmpty(local.map)) local.map = {};
						local.map[attributes.aid] = local.entry;
						util.dlCachePut(attributes.mmkey, local.map);
					}
				}
			}

			arrayAppend(result, {
				groupId:       groupId,
				artifactId:    artifactId,
				displayName:   local.name,
				// defensive: a metaMap entry may still hold a rate-limited
				// raw.githubusercontent.com URL or a leftover cdn.lucee.org/artifacts/ URL —
				// resolve it to the artifacts host at render (legacy CDN URLs are never kept)
				image:         util.githubRawToCdn(groupId, artifactId, local.image),
				latestVersion: local.latestVer,
				latestModified: local.latestModified
			});
		}, true, 20);
	} catch(e) {}
	return local.result;
}

</cfscript>
<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Downloads</title>
	<link rel="icon" type="image/png" href="/res/favicon.png">
	<cfinclude template="_lucee-head.cfm">
	<link rel="stylesheet" href="/res/download.css?v=12">
</head>
<body>
<cfoutput>

<!--- ── Header ── --->
<cfinclude template="_lucee-header.cfm">

<!--- ── Hero ── --->
<!--- ── Tracks ── --->
<div class="container">
<section class="tracks-section">
	<h2 class="section-title">Lucee Server</h2>

	<div class="tracks-grid">

		<!--- LTS --->
		<cfif len(tracks.lts ?: {})>
		<cfset t = tracks.lts>
		<cfset lnk = t.links>
		<article class="track-card">
			<div class="track-card-header">
				<span class="track-badge lts">LTS</span>
				<div class="track-meta">
					<h2>#util.formatVersion(t.version)#</h2>
					<div class="track-label">Long-Term Support — #t.minor#.x</div>
				</div>
			</div>
			<div class="track-card-body">
				<p class="track-desc">Production-hardened, security-patched for the long haul. Recommended for enterprise deployments.</p>
				<div class="dl-group-label">Popular downloads</div>
				<ul class="dl-list">
					<li><a href="https://hub.docker.com/r/lucee/lucee/tags?name=#encodeForHTMLAttribute(t.version)#" target="_blank">Docker Images</a> <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['docker'])#">i</i></li>
					<cfif structKeyExists(lnk,"linux-x64")>
					<li><a href="#lnk['linux-x64']#">Linux x64</a> #shaLink(t, 'linux-x64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['linux-x64'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"linux-aarch64")>
					<li><a href="#lnk['linux-aarch64']#">Linux aarch64</a> #shaLink(t, 'linux-aarch64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['linux-aarch64'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"jar")>
					<li><a href="#lnk.jar#">lucee.jar</a> #shaLink(t, 'jar')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['jar'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"lco")>
					<li><a href="#lnk.lco#">Core (.lco)</a> #shaLink(t, 'lco')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['lco'])#">i</i></li>
					</cfif>
				</ul>
				<details class="dl-other-formats">
					<summary class="dl-group-label">Other downloads</summary>
					<ul class="dl-list">
						<cfif structKeyExists(lnk,"win64")>
						<li><a href="#lnk.win64#">Windows x64</a> #shaLink(t, 'win64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['win64'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"express")>
						<li><a href="#lnk.express#">Express (ZIP)</a> #shaLink(t, 'express')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['express'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"light")>
						<li><a href="#lnk.light#">lucee-light.jar</a> #shaLink(t, 'light')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['light'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"zero")>
						<li><a href="#lnk.zero#">lucee-zero.jar</a> #shaLink(t, 'zero')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['zero'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"war")>
						<li><a href="#lnk.war#">WAR</a> #shaLink(t, 'war')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['war'])#">i</i></li>
						</cfif>
					</ul>
				</details>
			</div>
			<div class="track-card-footer">
				<a href="/versions.cfm?track=lts&minor=#encodeForURL(listFirst(t.minor, '.'))#">All releases</a>
				<span class="footer-sep">|</span>
				<a href="/versions.cfm?track=all&minor=#encodeForURL(t.minor)#&type=snapshot">All snapshots</a>
				<a href="/changelog.cfm?version=#encodeForURL(t.version)#" class="track-changelog-link">Changelog</a>
			</div>
		</article>
		</cfif>

		<!--- Stable --->
		<cfif len(tracks.stable ?: {})>
		<cfset t = tracks.stable>
		<cfset lnk = t.links>
		<article class="track-card">
			<div class="track-card-header">
				<span class="track-badge stable">Stable</span>
				<div class="track-meta">
					<h2>#util.formatVersion(t.version)#</h2>
					<div class="track-label">Latest stable — #t.minor#.x</div>
				</div>
			</div>
			<div class="track-card-body">
				<p class="track-desc">The current production-ready release with the latest features and improvements.</p>
				<div class="dl-group-label">Popular downloads</div>
				<ul class="dl-list">
					<li><a href="https://hub.docker.com/r/lucee/lucee/tags?name=#encodeForHTMLAttribute(t.version)#" target="_blank">Docker Images</a> <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['docker'])#">i</i></li>
					<cfif structKeyExists(lnk,"linux-x64")>
					<li><a href="#lnk['linux-x64']#">Linux x64</a> #shaLink(t, 'linux-x64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['linux-x64'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"linux-aarch64")>
					<li><a href="#lnk['linux-aarch64']#">Linux aarch64</a> #shaLink(t, 'linux-aarch64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['linux-aarch64'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"jar")>
					<li><a href="#lnk.jar#">lucee.jar</a> #shaLink(t, 'jar')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['jar'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"lco")>
					<li><a href="#lnk.lco#">Core (.lco)</a> #shaLink(t, 'lco')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['lco'])#">i</i></li>
					</cfif>
				</ul>
				<details class="dl-other-formats">
					<summary class="dl-group-label">Other downloads</summary>
					<ul class="dl-list">
						<cfif structKeyExists(lnk,"win64")>
						<li><a href="#lnk.win64#">Windows x64</a> #shaLink(t, 'win64')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['win64'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"express")>
						<li><a href="#lnk.express#">Express (ZIP)</a> #shaLink(t, 'express')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['express'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"light")>
						<li><a href="#lnk.light#">lucee-light.jar</a> #shaLink(t, 'light')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['light'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"zero")>
						<li><a href="#lnk.zero#">lucee-zero.jar</a> #shaLink(t, 'zero')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['zero'])#">i</i></li>
						</cfif>
						<cfif structKeyExists(lnk,"war")>
						<li><a href="#lnk.war#">WAR</a> #shaLink(t, 'war')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['war'])#">i</i></li>
						</cfif>
					</ul>
				</details>
			</div>
			<div class="track-card-footer">
				<a href="/versions.cfm?track=stable&minor=#encodeForURL(listFirst(t.minor, '.'))#">All releases</a>
				<span class="footer-sep">|</span>
				<a href="/versions.cfm?track=all&minor=#encodeForURL(t.minor)#&type=snapshot">All snapshots</a>
				<a href="/changelog.cfm?version=#encodeForURL(t.version)#" class="track-changelog-link">Changelog</a>
			</div>
		</article>
		</cfif>

		<!--- Edge — one card per minor that has beta/RC but no stable release yet --->
		<cfloop array="#tracks.edgeList#" item="t">
		<cfset lnk = t.links>
		<article class="track-card">
			<div class="track-card-header">
				<span class="track-badge edge">Edge</span>
				<div class="track-meta">
					<h2>#util.formatVersion(t.version)#</h2>
					<div class="track-label">Beta preview — #t.minor#.x</div>
				</div>
			</div>
			<div class="track-card-body">
				<div class="notice">Beta releases — not recommended for production environments.</div>
				<p class="track-desc">Cutting-edge features in active development. Help shape the next major version.</p>
				<div class="dl-group-label">Downloads</div>
				<ul class="dl-list">
					<cfif structKeyExists(lnk,"jar")>
					<li><a href="#lnk.jar#">lucee.jar</a> #shaLink(t, 'jar')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['jar'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"light")>
					<li><a href="#lnk.light#">lucee-light.jar</a> #shaLink(t, 'light')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['light'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"zero")>
					<li><a href="#lnk.zero#">lucee-zero.jar</a> #shaLink(t, 'zero')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['zero'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"lco")>
					<li><a href="#lnk.lco#">Core (.lco)</a> #shaLink(t, 'lco')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['lco'])#">i</i></li>
					</cfif>
					<cfif structKeyExists(lnk,"express")>
					<li><a href="#lnk.express#">Express (ZIP)</a> #shaLink(t, 'express')# <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['express'])#">i</i></li>
					</cfif>
					<li><a href="https://hub.docker.com/r/lucee/lucee/tags?name=#encodeForHTMLAttribute(t.version)#" target="_blank">Docker Images</a> <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.DL_INFO['docker'])#">i</i></li>
				</ul>
			</div>
			<div class="track-card-footer">
				<a href="/versions.cfm?track=edge&minor=#encodeForURL(listFirst(t.minor, '.'))#">All releases</a>
				<span class="footer-sep">|</span>
				<a href="/versions.cfm?track=edge&minor=#encodeForURL(t.minor)#&type=snapshot">All snapshots</a>
				<a href="/changelog.cfm?version=#encodeForURL(t.version)#" class="track-changelog-link">Changelog</a>
			</div>
		</article>
		</cfloop>

	</div><!--- .tracks-grid --->

	<p class="text-muted text-small mt-4">
		Also available via
		<a href="https://mvnrepository.com/artifact/org.lucee/lucee" target="_blank">Maven Central</a> &middot;
		<a href="https://www.forgebox.io/view/lucee" target="_blank">CommandBox / ForgeBox</a> &middot;
		<a href="#DOCKER_DOCS#" target="_blank">Docker setup guide</a> &middot;
		<a href="/versions.cfm">All releases</a> &middot;
		<a href="/versions.cfm?track=all&type=snapshot">All snapshots</a>
	</p>

</section>
<cfflush>
<hr class="section-divider">

<!--- ── LuCLI ── --->
<cfif lucliShow>
<cfset lucliLinks = util.lucliLinks(lucliRelease)>
<cfset lucliCmds  = util.lucliInstallCommands()>
<section class="lucli-section" id="lucli">
	<h2 class="section-title">LuCLI</h2>
	<p class="lucli-intro">
		The Lucee command line: run CFML scripts and start a Lucee server for any project folder with a single command.
		Works with Lucee 6.2 and later and needs Java 21 or newer.
	</p>

	<div class="lucli-grid">

		<article class="track-card">
			<div class="track-card-header">
				<span class="track-badge cli">CLI</span>
				<div class="track-meta">
					<h2>#encodeForHTML(lucliRelease.version)#</h2>
					<div class="track-label">Latest release</div>
				</div>
			</div>
			<div class="track-card-body">
				<div class="dl-group-label">Popular downloads</div>
				<ul class="dl-list">
					<cfloop array="#lucliLinks#" item="l">
					<cfif l.group == "popular">
					<li><a href="#encodeForHTMLAttribute(l.url)#">#encodeForHTML(l.label)#</a> <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.LUCLI_INFO[l.key])#">i</i></li>
					</cfif>
					</cfloop>
				</ul>
				<details class="dl-other-formats">
					<summary class="dl-group-label">Other downloads</summary>
					<ul class="dl-list">
						<cfloop array="#lucliLinks#" item="l">
						<cfif l.group == "other">
						<li><a href="#encodeForHTMLAttribute(l.url)#">#encodeForHTML(l.label)#</a> <i class="info-icon" data-tooltip="#encodeForHTMLAttribute(util.LUCLI_INFO[l.key])#">i</i></li>
						</cfif>
						</cfloop>
					</ul>
				</details>
			</div>
			<div class="track-card-footer">
				<a href="/lucli.cfm">All releases</a>
				<span class="footer-sep">|</span>
				<a href="#encodeForHTMLAttribute(util.LUCLI_SITE)#docs/" target="_blank">Documentation</a>
			</div>
		</article>

		<article class="track-card lucli-install">
			<div class="track-card-header">
				<span class="track-badge cli">Install</span>
				<div class="track-meta">
					<h2>One-line install</h2>
					<div class="track-label">Installs the latest release</div>
				</div>
			</div>
			<div class="track-card-body">
				<cfloop array="#lucliCmds#" item="c">
				<cfif c.primary>
				<div class="dl-group-label">#encodeForHTML(c.label)#</div>
				<div class="code-block">
					<button class="copy-btn" data-copy="lucli-home-#c.id#">Copy</button>
					<pre id="lucli-home-#c.id#">#encodeForHTML(c.cmd)#</pre>
				</div>
				</cfif>
				</cfloop>
				<details class="dl-other-formats">
					<summary class="dl-group-label">More ways to install</summary>
					<div class="lucli-more">
						<cfloop array="#lucliCmds#" item="c">
						<cfif !c.primary>
						<div class="lucli-more-label">#encodeForHTML(c.label)#</div>
						<div class="code-block">
							<button class="copy-btn" data-copy="lucli-home-#c.id#">Copy</button>
							<pre id="lucli-home-#c.id#">#encodeForHTML(c.cmd)#</pre>
						</div>
						</cfif>
						</cfloop>
					</div>
				</details>
			</div>
			<div class="track-card-footer">
				<a href="/lucli.cfm##install">Install a specific version</a>
			</div>
		</article>

	</div><!--- .lucli-grid --->

	<cfif len(lucli.latestSnapshot ?: "")>
	<p class="text-muted text-small lucli-snapshot-note">
		Preview build of the next version: <a href="/lucli.cfm##snapshots">#encodeForHTML(lucli.latestSnapshot)#</a>
		&mdash; for testing only, use a release for anything lasting.
	</p>
	</cfif>
</section>
<hr class="section-divider">
</cfif>

<!--- ── Extensions ── --->
<cfscript>
extensions = [];
for (gid in ["org.lucee", "io.forgebox"]) {
	extensions.addAll(loadGroupExtensions(gid));
}

// sort all extensions alphabetically by display name
arraySort(extensions, function(a, b) { return compare(lCase(a.displayName), lCase(b.displayName)); });

</cfscript>

<section class="extensions-section" id="extensions">
	<div class="ext-section-header">
		<h2 class="section-title" style="margin-bottom:0;">Extensions</h2>
		<div class="ext-search-wrap">
			<input type="search" id="ext-search" class="ext-search" placeholder="Search extensions…" autocomplete="off">
		</div>
	</div>
	<p class="text-muted text-small" style="margin-bottom:24px;">
		Extensions add functionality to Lucee — datasource drivers, cache providers, document processing, scripting languages, and more.
		Each extension is a self-contained <code>.lex</code> package that Lucee installs and manages automatically.
		Click an extension to see versions and installation instructions.
	</p>

	<cfif arrayIsEmpty(extensions)>
		<p class="text-muted">Could not load extensions — please try again later.</p>
	<cfelse>
		<p class="text-muted text-small" id="ext-no-results" style="display:none;">No extensions match your search.</p>
		<div class="ext-grid" id="ext-grid">
		<cfloop array="#extensions#" item="ext">
			<cfflush>
			<div class="ext-card" role="link" tabindex="0"
				onclick="location.href='/extension.cfm?groupId=#encodeForURL(ext.groupId)#&artifactId=#encodeForURL(ext.artifactId)#'"
				data-name="#lCase(encodeForHTMLAttribute(ext.displayName))#">
				<div class="ext-card-header">
					<cfif len(ext.image)>
					<img class="ext-card-logo"
						src="<cfif left(ext.image,4) eq 'http' or  left(ext.image,1) eq '/'>#encodeForHTMLAttribute(ext.image)#<cfelse>data:image/png;base64,#encodeForHTMLAttribute(ext.image)#</cfif>"
						alt="#encodeForHTMLAttribute(ext.displayName)# logo">
					</cfif>
					<div>
						<h3>#encodeForHTML(ext.displayName)#</h3>
						<div class="ext-artifact">#encodeForHTML(ext.groupId)#:#encodeForHTML(ext.artifactId)#</div>
						<cfif len(ext.latestVersion)>
						<div class="ext-card-version">#encodeForHTML(ext.latestVersion)#<cfif len(ext.latestModified ?: "")> · #encodeForHTML(ext.latestModified)#</cfif></div>
						</cfif>
					</div>
					<span class="ext-card-arrow">→</span>
				</div>
				<div class="ext-card-footer">
					<a class="ext-dl-btn" href="/download.cfm?groupId=#encodeForURL(ext.groupId)#&artifactId=#encodeForURL(ext.artifactId)#" onclick="event.stopPropagation()">Download .lex</a>
				</div>
			</div>
		</cfloop>
		</div>
	</cfif>

	<p class="text-muted text-small mt-4">
		Extension updates and changelogs are posted in the
		<a href="https://dev.lucee.org/c/hacking/extensions/5" target="_blank">Extensions forum category</a>.
	</p>
</section>
</div><!--- .container --->

<!--- ── Footer ── --->
<footer class="site-footer">
	<span>&copy; Lucee Association Switzerland</span>
	<span>
		<a href="https://github.com/lucee" target="_blank">GitHub</a> &middot;
		<a href="https://dev.lucee.org"    target="_blank">Forum</a> &middot;
		<a href="https://docs.lucee.org"   target="_blank">Docs</a> &middot;
		<a href="https://hub.docker.com/r/lucee/lucee" target="_blank">Docker Hub</a>
	</span>
</footer>

</cfoutput>
<script>
document.querySelectorAll('.copy-btn').forEach(function(btn) {
	btn.addEventListener('click', function() {
		var pre = document.getElementById(btn.dataset.copy);
		if (!pre || !navigator.clipboard) return;
		navigator.clipboard.writeText(pre.textContent).then(function() {
			btn.textContent = 'Copied!';
			btn.classList.add('copied');
			setTimeout(function() {
				btn.textContent = 'Copy';
				btn.classList.remove('copied');
			}, 2000);
		});
	});
});
</script>
<script>
(function() {
	var input   = document.getElementById('ext-search');
	var grid    = document.getElementById('ext-grid');
	var noRes   = document.getElementById('ext-no-results');
	if (!input || !grid) return;
	input.addEventListener('input', function() {
		var q = input.value.trim().toLowerCase();
		var cards = grid.querySelectorAll('.ext-card');
		var visible = 0;
		cards.forEach(function(card) {
			var match = !q || card.dataset.name.indexOf(q) !== -1;
			card.style.display = match ? '' : 'none';
			if (match) visible++;
		});
		noRes.style.display = (q && visible === 0) ? '' : 'none';
	});
})();
</script>
</body>
</html>