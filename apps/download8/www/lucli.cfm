<cfscript>
util = application.util;

lucli        = util.getLucliVersions();
lucliRelease = isEmpty(lucli) ? {} : util.getLucliRelease(lucli);
lucliShow    = !isEmpty(lucliRelease);

// do not pin an "unavailable" page in the HTML cache: the next request tries again
if (!lucliShow) {
	request.skipHtmlCache = true;
	cfheader(statusCode=503, statusText="Service Unavailable");
}

MAX_SNAPSHOTS = 15;
</cfscript>
<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>LuCLI — Lucee Downloads</title>
	<link rel="icon" type="image/png" href="/res/favicon.png">
	<cfinclude template="_lucee-head.cfm">
	<link rel="stylesheet" href="/res/download.css?v=12">
</head>
<body>
<cfoutput>

<cfinclude template="_lucee-header.cfm">

<div class="container">
	<div class="page-header">
		<div class="breadcrumb"><a href="/">Downloads</a> › LuCLI</div>
		<h1>LuCLI <span class="track-badge cli" style="font-size:13px;vertical-align:middle;">CLI</span></h1>
		<p class="lucli-intro" style="margin-top:8px;">
			The Lucee command line: run CFML scripts and start a Lucee server for any project folder with a single command.
			Works with Lucee 6.2 and later and needs Java 21 or newer.
			<a href="#encodeForHTMLAttribute(util.LUCLI_SITE)#docs/" target="_blank">Documentation</a>
		</p>
	</div>

<cfif !lucliShow>
	<p class="text-muted">
		The LuCLI downloads could not be loaded &mdash; please try again later or visit
		<a href="#encodeForHTMLAttribute(util.LUCLI_SITE)#" target="_blank">lucli.dev</a>.
	</p>
<cfelse>
	<cfset latestVer = lucliRelease.version>

	<!--- ── Latest release ── --->
	<div class="lucli-block">
		<h2>Latest release #encodeForHTML(latestVer)#</h2>
		<div class="dl-links-wrap">
			<table class="versions-table">
				<tbody>
					<tr>
						<td><strong>#encodeForHTML(latestVer)#</strong></td>
						<td><span class="version-type-badge release">Release</span></td>
						<td>
							<div class="dl-links">
								<cfloop array="#util.lucliLinks(lucliRelease)#" item="l">
								<a href="#encodeForHTMLAttribute(l.url)#" class="has-tooltip" data-tooltip="#encodeForHTMLAttribute(util.LUCLI_INFO[l.key])#">#encodeForHTML(l.label)#</a>
								</cfloop>
							</div>
						</td>
					</tr>
				</tbody>
			</table>
		</div>
	</div>

	<!--- ── Install ── --->
	<div class="lucli-block lucli-install" id="install">
		<h2>Install</h2>
		<cfset cmdsLatest = util.lucliInstallCommands()>
		<cfloop array="#cmdsLatest#" item="c">
		<div class="dl-group-label">#encodeForHTML(c.label)#</div>
		<div class="code-block">
			<button class="copy-btn" data-copy="lucli-cmd-#c.id#">Copy</button>
			<pre id="lucli-cmd-#c.id#">#encodeForHTML(c.cmd)#</pre>
		</div>
		</cfloop>

		<div class="dl-group-label" style="margin-top:20px;">Pin version #encodeForHTML(latestVer)#</div>
		<cfloop array="#util.lucliInstallCommands(latestVer)#" item="c">
		<cfif c.id == "sh" || c.id == "ps" || c.id == "docker">
		<div class="lucli-more-label">#encodeForHTML(c.label)#</div>
		<div class="code-block" style="margin-top:6px;margin-bottom:10px;">
			<button class="copy-btn" data-copy="lucli-pin-#c.id#">Copy</button>
			<pre id="lucli-pin-#c.id#">#encodeForHTML(c.cmd)#</pre>
		</div>
		</cfif>
		</cfloop>
		<p class="text-muted text-small">Replace the version number to install a different release.</p>
	</div>

	<!--- ── All releases ── --->
	<div class="lucli-block" id="releases">
		<h2>All releases</h2>
		<table class="versions-table">
			<thead>
				<tr>
					<th>Version</th>
					<th>Type</th>
					<th>Downloads</th>
				</tr>
			</thead>
			<tbody>
			<cfloop array="#lucli.releases#" item="rel">
				<cfif !util.lucliHasDownloads(rel)><cfcontinue></cfif>
				<tr>
					<td><strong>#encodeForHTML(rel.version)#</strong></td>
					<td>
						<cfif rel.prerelease>
						<span class="version-type-badge beta">Pre-release</span>
						<cfelse>
						<span class="version-type-badge release">Release</span>
						</cfif>
					</td>
					<td>
						<div class="dl-links">
							<cfloop array="#util.lucliLinks(rel)#" item="l">
							<a href="#encodeForHTMLAttribute(l.url)#" class="has-tooltip" data-tooltip="#encodeForHTMLAttribute(util.LUCLI_INFO[l.key])#">#encodeForHTML(l.label)#</a>
							</cfloop>
						</div>
					</td>
				</tr>
			</cfloop>
			</tbody>
		</table>
	</div>

	<!--- ── Snapshots ── --->
	<cfif len(lucli.latestSnapshot ?: "")>
	<div class="lucli-block" id="snapshots">
		<h2>Snapshots</h2>
		<div class="notice">
			<strong>Snapshots are temporary.</strong> Snapshot builds are previews of the next version, published
			automatically with every change. They can be removed at any time and may be unstable &mdash; use them
			for testing only, and use a <a href="##releases">release</a> for anything lasting.
		</div>
		<table class="versions-table" style="margin-top:16px;">
			<thead>
				<tr>
					<th>Version</th>
					<th>Type</th>
					<th>Downloads</th>
				</tr>
			</thead>
			<tbody>
				<tr>
					<td><strong>#encodeForHTML(lucli.latestSnapshot)#</strong></td>
					<td><span class="version-type-badge snapshot">Latest snapshot</span></td>
					<td>
						<div class="dl-links">
							<cfloop array="#util.lucliSnapshotLinks()#" item="l">
							<a href="#encodeForHTMLAttribute(l.url)#">#encodeForHTML(l.label)#</a>
							</cfloop>
						</div>
					</td>
				</tr>
				<cfset snapCount = 0>
				<cfloop array="#lucli.snapshots#" item="sv">
					<cfif sv == lucli.latestSnapshot><cfcontinue></cfif>
					<cfset snapCount++>
					<cfif snapCount gt MAX_SNAPSHOTS><cfbreak></cfif>
					<tr>
						<td><strong>#encodeForHTML(sv)#</strong></td>
						<td><span class="version-type-badge snapshot">Snapshot</span></td>
						<td>
							<div class="dl-links">
								<cfloop array="#util.lucliSnapshotLinks(sv)#" item="l">
								<a href="#encodeForHTMLAttribute(l.url)#">#encodeForHTML(l.label)#</a>
								</cfloop>
							</div>
						</td>
					</tr>
				</cfloop>
			</tbody>
		</table>
	</div>
	</cfif>
</cfif>

	<p class="text-muted text-small" style="margin-top:8px;">
		<a href="/">← Back to Downloads</a>
	</p>
</div>

<footer class="site-footer">
	<span>&copy; Lucee Association Switzerland</span>
	<span>
		<a href="https://github.com/lucee" target="_blank">GitHub</a> &middot;
		<a href="https://dev.lucee.org"    target="_blank">Forum</a> &middot;
		<a href="https://docs.lucee.org"   target="_blank">Docs</a>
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
</body>
</html>
