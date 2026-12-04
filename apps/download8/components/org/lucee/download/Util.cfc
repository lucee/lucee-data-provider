component accessors="false" {

	// public extension logos (and later other small artifacts).
	// Override with ARTIFACTS_URL (trailing slash is added when missing). init() applies the env value.
	this.ARTIFACTS_URL = "https://artifacts.lucee.org/";
	// tests: a struct of url > boolean, skips the HTTP existence check when the URL is a key
	this.artifactLogoProbe = {};
	// base for GitHub Release assets (installers, express, war and, for 7.1+, the core files)
	this.GITHUB_RELEASES = "https://github.com/lucee/Lucee/releases/download/";
	// core file types served from GitHub Releases for 7.1+ (6.2 / 7.0 keep their current sources)
	this.GITHUB_CORE_TYPES = ["jar", "light", "zero", "lco", "express", "war", "win64", "linux-x64", "linux-aarch64"];

	// LuCLI downloads are served from this host (releases redirect to GitHub Releases, snapshots are
	// served directly). Override with LUCLI_URL (trailing slash is added when missing).
	this.LUCLI_URL = "https://lucli.lucee.org/";
	this.LUCLI_SITE = "https://lucli.dev/";
	this.LUCLI_INFO = {
		"macos":     "macOS binary — runs on macOS (Intel and Apple Silicon). Needs Java 21 or newer on your PATH.",
		"linux":     "Linux binary — runs on x64 and aarch64 Linux. Needs Java 21 or newer on your PATH.",
		"windows":   "Windows launcher (.exe) — needs Java 21 or newer on your PATH.",
		"bat":       "Windows launcher script (.bat) — needs Java 21 or newer on your PATH.",
		"jar":       "lucli.jar — runs anywhere with Java 21 or newer: java -jar lucli.jar",
		"zip":       "Windows zip — the Windows launcher packaged as a zip file.",
		"checksums": "SHA-256 checksums of the files in this release.",
		"notes":     "Release notes for this version."
	};

	this.DL_INFO = {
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

	// cache storage lives in the component instance (application scope via application.util)
	variables.cache    = {};
	variables.cacheDir = "";

	function init() {
		this.ARTIFACTS_URL = artifactsBaseUrl();
		this.LUCLI_URL = lucliBaseUrl();
		return this;
	}

	// ── Version helpers ───────────────────────────────────────────────────

	function getMinor(ver) {
		local.base  = listFirst(ver, "-");
		local.parts = listToArray(local.base, ".");
		if (arrayLen(local.parts) >= 2) return local.parts[1] & "." & local.parts[2];
		return "";
	}

	function getType(ver) {
		local.v = lCase(ver);
		if (findNoCase("-snapshot", local.v)) return "snapshot";
		if (findNoCase("-beta",     local.v)) return "beta";
		if (findNoCase("-alpha",    local.v)) return "alpha";
		if (findNoCase("-rc",       local.v)) return "rc";
		return "release";
	}

	function formatVersion(ver) {
		return listFirst(ver, "-");
	}

	function parseDate(dateStr) {
		try {
			if (len(trim(dateStr))) return dateFormat(parseDateTime(dateStr), "mmm d, yyyy");
		} 
		catch(e) {
			cflog(log:"application",exception:e,type:"error");
		}
		return "";
	}

	function artifactDisplayName(artifactId) {
		local.words  = listToArray(artifactId, "-");
		local.result = [];
		for (local.w in local.words) {
			arrayAppend(local.result, uCase(left(local.w, 1)) & lCase(right(local.w, len(local.w)-1)));
		}
		return arrayToList(local.result, " ");
	}

	// The version to advertise as "latest" for an extension: the newest stable release,
	// falling back to the newest version overall when there is no release yet. The version
	// list is already sorted descending, so the first release wins. Used by the overview
	// card so it matches the detail page (which installs the latest release) instead of
	// showing a pre-release or a frozen, stale value.
	public string function latestDisplayVersion(versions) {
		for (var v in arguments.versions) {
			if (getType(v) == "release") return v;
		}
		return arrayIsEmpty(arguments.versions) ? "" : arguments.versions[1];
	}

	function versionCompare(v1, v2) {
		local.a   = listToArray(listFirst(v1,"-"), ".");
		local.b   = listToArray(listFirst(v2,"-"), ".");
		local.len = max(arrayLen(local.a), arrayLen(local.b));
		for (local.i = 1; local.i <= local.len; local.i++) {
			local.n1 = val(local.a[local.i] ?: "0");
			local.n2 = val(local.b[local.i] ?: "0");
			if (local.n1 > local.n2) return 1;
			if (local.n1 < local.n2) return -1;
		}
		return 0;
	}

	// express is published as a GitHub release asset (built by the main workflow) for every
	// non-snapshot version, not on the CDN. The tag and asset name are the full version,
	// including any -RC/-BETA suffix.
	function expressUrl(ver) {
		return this.GITHUB_RELEASES & ver & "/lucee-express-" & ver & ".zip";
	}

	// Installer and WAR links for a release. These are GitHub release assets (the S3/CDN
	// path is retired). jar / light / lco are intentionally omitted — callers take those
	// from LuceeVersionsDetail() (Maven) or githubCoreLinks() (7.1+). When neither has a
	// URL, the download is simply not offered.
	function cdnLinks(ver) {
		local.gh = this.GITHUB_RELEASES & ver & "/";
		return {
			win64:           local.gh & "lucee-" & ver & "-windows-x64-installer.exe",
			"linux-x64":     local.gh & "lucee-" & ver & "-linux-x64-installer.run",
			"linux-aarch64": local.gh & "lucee-" & ver & "-linux-aarch64-installer.run",
			war:             local.gh & "lucee-" & ver & ".war"
		};
	}

	// Resolve the lucee-light download URL. light lives on Maven (the "-light" classifier
	// next to the jar) and on GitHub releases. Prefer Maven (same mirror as the jar), then
	// GitHub (non-snapshot), taking the first that exists; cache the result per version so
	// the probe runs once. If neither has a copy, return "" — there is no CDN fallback —
	// and the caller hides the link or returns 404.
	function lightUrl(ver, jarUrl="") {
		local.key    = "luceeLightUrl_" & arguments.ver;
		local.cached = dlCacheGet(local.key);
		if (!isEmpty(local.cached) && structKeyExists(local.cached, "url")
			&& (!structKeyExists(local.cached, "expiresAt") || now().getTime() < local.cached.expiresAt))
			return local.cached.url;

		local.candidates = [];
		if (len(arguments.jarUrl)) arrayAppend(local.candidates, reReplace(arguments.jarUrl, "\.jar$", "-light.jar"));
		if (getType(arguments.ver) != "snapshot")
			arrayAppend(local.candidates, this.GITHUB_RELEASES & arguments.ver & "/lucee-light-" & arguments.ver & ".jar");

		local.chosen = "";
		for (local.c in local.candidates) {
			try {
				cfhttp(method="head", url=local.c, timeout=8, redirect=true, result="local.r");
				if (find("200", local.r.statuscode ?: "")) { local.chosen = local.c; break; }
			} catch (any e) {}
		}

		local.entry = { url: local.chosen };
		if (!len(local.chosen)) {
			// miss: re-check after an hour, in case the file is published later
			local.entry.expiresAt = dateAdd("h", 1, now()).getTime();
		} else {
			local.exp = snapshotUrlExpiry({ jar: local.chosen });
			if (!isNull(local.exp)) local.entry.expiresAt = local.exp;
		}
		dlCachePut(local.key, local.entry);
		return local.chosen;
	}

	// ── GitHub Release core files (7.1+) ─────────────────────────────────

	// true for non-snapshot versions from 7.1 on, whose jar / light / zero / lco / express are
	// taken from the GitHub Release; 6.2 and 7.0 keep their current Maven sources
	function isGithubCoreVersion(ver) {
		if (getType(arguments.ver) == "snapshot") return false;
		local.parts = listToArray(listFirst(arguments.ver, "-"), ".");
		if (arrayLen(local.parts) < 2 || !isNumeric(local.parts[1]) || !isNumeric(local.parts[2])) return false;
		local.major = val(local.parts[1]);
		local.minor = val(local.parts[2]);
		return local.major > 7 || (local.major == 7 && local.minor >= 1);
	}

	// GitHub Release asset name of a core download type ("" when it is not a release asset)
	function githubAssetName(ver, type) {
		switch (arguments.type) {
			case "jar":     return "lucee-" & arguments.ver & ".jar";
			case "light":   return "lucee-light-" & arguments.ver & ".jar";
			case "zero":    return "lucee-zero-" & arguments.ver & ".jar";
			case "lco":     return arguments.ver & ".lco";
			case "express": return "lucee-express-" & arguments.ver & ".zip";
			case "war":           return "lucee-" & arguments.ver & ".war";
			case "win64":         return "lucee-" & arguments.ver & "-windows-x64-installer.exe";
			case "linux-x64":     return "lucee-" & arguments.ver & "-linux-x64-installer.run";
			case "linux-aarch64": return "lucee-" & arguments.ver & "-linux-aarch64-installer.run";
		}
		return "";
	}

	// candidate URLs of a core file on GitHub Releases, in lookup order. The release tag is the
	// numeric version without qualifier (7.1.2.184-RC -> 7.1.2.184); releases backfilled before
	// that convention use the full version as tag, so that is tried second.
	function githubAssetCandidates(ver, type) {
		if (!isGithubCoreVersion(arguments.ver) || !arrayContains(this.GITHUB_CORE_TYPES, arguments.type)) return [];
		local.name = githubAssetName(arguments.ver, arguments.type);
		local.tags = [listFirst(arguments.ver, "-")];
		if (local.tags[1] != arguments.ver) arrayAppend(local.tags, arguments.ver);
		local.urls = [];
		for (local.tag in local.tags) arrayAppend(local.urls, this.GITHUB_RELEASES & local.tag & "/" & local.name);
		return local.urls;
	}

	// URL of a 7.1+ core file on GitHub Releases, or "" when it is not there (the caller then
	// keeps its current source). Release assets are immutable, so a hit is cached forever; a
	// miss is re-checked after an hour, in case the assets are uploaded after the version shows up.
	function githubAssetUrl(ver, type) {
		local.candidates = githubAssetCandidates(arguments.ver, arguments.type);
		if (arrayIsEmpty(local.candidates)) return "";
		local.key    = "luceeGithubAsset_" & arguments.type & "_" & arguments.ver;
		local.cached = dlCacheGet(local.key);
		if (!isEmpty(local.cached) && structKeyExists(local.cached, "url")
			&& (!structKeyExists(local.cached, "expiresAt") || now().getTime() < local.cached.expiresAt))
			return local.cached.url;

		local.entry = { url: "" };
		for (local.c in local.candidates) {
			try {
				cfhttp(method="head", url=local.c, timeout=8, redirect=true, result="local.r");
				if (find("200", local.r.statuscode ?: "")) { local.entry.url = local.c; break; }
			} catch (any e) {}
		}
		if (!len(local.entry.url)) local.entry.expiresAt = dateAdd("h", 1, now()).getTime();
		dlCachePut(local.key, local.entry);
		return local.entry.url;
	}

	// GitHub Release links for the core files of a 7.1+ version (only the ones that exist)
	function githubCoreLinks(ver) {
		local.links = {};
		if (!isGithubCoreVersion(arguments.ver)) return local.links;
		for (local.type in this.GITHUB_CORE_TYPES) {
			local.u = githubAssetUrl(arguments.ver, local.type);
			if (len(local.u)) local.links[local.type] = local.u;
		}
		return local.links;
	}

	// URL of the "<file>.sha256" checksum (sha256sum format) next to a GitHub Release asset,
	// or "" when the asset is not on GitHub Releases or the release has no checksum file
	// (releases before the checksums were added). A hit is cached forever (release assets are
	// immutable), a miss is re-checked after an hour, in case the file is uploaded later.
	function githubChecksumUrl(assetUrl) {
		if (left(arguments.assetUrl ?: "", len(this.GITHUB_RELEASES)) != this.GITHUB_RELEASES) return "";
		local.c      = arguments.assetUrl & ".sha256";
		local.key    = "luceeGithubSha256_" & hash(local.c);
		local.cached = dlCacheGet(local.key);
		if (!isEmpty(local.cached) && structKeyExists(local.cached, "url")
			&& (!structKeyExists(local.cached, "expiresAt") || now().getTime() < local.cached.expiresAt))
			return local.cached.url;
		local.entry = { url: "" };
		try {
			cfhttp(method="head", url=local.c, timeout=8, redirect=true, result="local.r");
			if (find("200", local.r.statuscode ?: "")) local.entry.url = local.c;
		} catch (any e) {}
		if (!len(local.entry.url)) local.entry.expiresAt = dateAdd("h", 1, now()).getTime();
		dlCachePut(local.key, local.entry);
		return local.entry.url;
	}

	// checksum links for a struct of download links (type -> URL): only the types whose
	// GitHub Release asset has a .sha256 file next to it
	function githubChecksumLinks(required struct links) {
		local.res = {};
		for (local.k in arguments.links) {
			if (!isSimpleValue(arguments.links[local.k])) continue;
			local.u = githubChecksumUrl(arguments.links[local.k]);
			if (len(local.u)) local.res[local.k] = local.u;
		}
		return local.res;
	}

	// ── Extension images ─────────────────────────────────────────────────

	// Public base URL for hosted extension logos. Default:
	// https://artifacts.lucee.org/
	public string function artifactsBaseUrl() {
		var base = trim(server.system.environment.ARTIFACTS_URL ?: "");
		if (!len(base)) base = "https://artifacts.lucee.org/";
		if (right(base, 1) != "/") base &= "/";
		return base;
	}

	// {base}{group}-{artifact}.png with dots turned into dashes. No version in the path.
	public string function artifactLogoUrl(groupId, artifactId) {
		return this.ARTIFACTS_URL & replace(arguments.groupId, ".", "-", "all") & "-" & replace(arguments.artifactId, ".", "-", "all") & ".png";
	}

	// A logo still pointing at the retired cdn.lucee.org/artifacts/ prefix.
	public boolean function isLegacyCdnArtifactUrl(image) {
		return findNoCase("https://cdn.lucee.org/artifacts/", arguments.image ?: "") == 1;
	}

	// Resolve a rate-limited raw.githubusercontent.com logo URL, or a leftover
	// cdn.lucee.org/artifacts/ URL, to artifacts.lucee.org. Keyed by maven
	// coordinates (repo/branch-agnostic); anything else is returned unchanged.
	// Called both when caching metadata and defensively at render time.
	// A leftover CDN URL is never returned: if the hosted file exists, use it;
	// otherwise drop the image (return "") so the page does not render a retired
	// or broken CDN link. A GitHub raw URL is kept when the hosted file is missing.
	public string function githubRawToCdn(groupId, artifactId, image) {
		var src = arguments.image ?: "";
		if (findNoCase("raw.githubusercontent.com/", src) || isLegacyCdnArtifactUrl(src)) {
			var hosted = artifactLogoUrl(arguments.groupId, arguments.artifactId);
			// Prefer the artifacts host (GitHub raw is rate-limited; the old CDN is retired),
			// but only when the file actually exists — not every extension has a copy, and
			// rewriting to a missing file turns a working logo into a broken 404 image.
			// Existence is cached, so this is not an HTTP call on every render.
			if (artifactLogoExists(hosted)) return hosted;
			if (isLegacyCdnArtifactUrl(src)) return "";
			return src;
		}
		return src;
	}

	// Does an artifact logo exist on the configured artifacts host? Cached: a
	// definitive 2xx/3xx (exists) or 404/410 (missing) is remembered; a transient
	// failure (timeout, 0, 5xx) is not cached and simply falls back to the original
	// URL for this render, to be retried later.
	private boolean function artifactLogoExists(url) {
		if (isStruct(this.artifactLogoProbe ?: {}) && structKeyExists(this.artifactLogoProbe, arguments.url)) {
			return this.artifactLogoProbe[arguments.url] ? true : false;
		}
		var key = "artifactLogoExists_" & hash(arguments.url);
		var c   = dlCacheGet(key);
		if (structKeyExists(c, "exists")) return c.exists;
		var code = 0;
		try {
			http url=arguments.url method="head" timeout="5" result="local.res";
			code = val(local.res.status_code ?: 0);
		} catch(e) {}
		if (code >= 200 && code < 400) { dlCachePut(key, { exists: true,  cachedAt: now() }); return true;  }
		if (code == 404 || code == 410) { dlCachePut(key, { exists: false, cachedAt: now() }); return false; }
		return false; // transient — do not cache, fall back to the original URL this time
	}

	// A pom <image> may be a relative "./<artifactId>-<version>-logo.png" pointing at a logo
	// deployed as a maven artifact next to the .lex. Resolve it against the .lex's maven
	// directory so it is host-agnostic (follows whatever mirror serves the extension). If
	// there is no usable base URL, fall back to the artifacts host. Non-relative values pass
	// through unchanged.
	public string function resolveRelativeImage(groupId, artifactId, image, base) {
		if (left(arguments.image ?: "", 2) != "./") return arguments.image ?: "";
		if (left(arguments.base ?: "", 4) == "http")
			return mid(arguments.base, 1, len(arguments.base) - len(listLast(arguments.base, "/"))) & listLast(arguments.image, "/");
		return artifactLogoUrl(arguments.groupId, arguments.artifactId);
	}

	// Converts a raw image value to a web-accessible URL.
	// If already a URL, returns it unchanged.
	// If base64, writes to /downloads/ (persistent) and copies to webroot, returns the path.
	public string function toImageReference(groupId, artifactId, image) {
		if (!len(arguments.image)) return "";
		arguments.image = githubRawToCdn(arguments.groupId, arguments.artifactId, arguments.image);
		if (left(arguments.image, 1) == "/" || left(arguments.image, 4) == "http") return arguments.image;

		var filename    = "logo-" & replace(arguments.groupId, ".", "-", "all") & "-" & replace(arguments.artifactId, ".", "-", "all") & ".png";
		var storagePath = getCacheDirectory()& "/" & filename;
		var webrootPath = "/var/www/" & filename;
		lock name="imgwrite-#filename#" type="exclusive" timeout="30" {
			if (!fileExists(storagePath)) {
				var b64 = arguments.image;
				if (find(",", b64)) b64 = listLast(b64, ",");
				var img     = ImageReadBase64(b64);
				var maxSize = 128;
				var info    = ImageInfo(img);
				if (info.width > maxSize || info.height > maxSize) {
					if (info.width >= info.height)
						ImageResize(img, maxSize, "");
					else
						ImageResize(img, "", maxSize);
				}
				ImageWrite(img, storagePath, 1, true);
			}
			if (!fileExists(webrootPath)) fileCopy(storagePath, webrootPath);
		}

		return "/" & filename;
	}

	// ── Three-tier cache: component variables → file → fetch ─────────────

	public string function getCacheDirectory() {
		if (len(variables.cacheDir)) return variables.cacheDir;
		local.dir = server.system.environment.CACHE_DIRECTORY ?: "";
		if (!len(local.dir)) {
			// default: /var/cache (alongside /var/www and /var/components)
			local.dir = "/var/cache";
		}
		if (!directoryExists(local.dir)) directoryCreate(local.dir, true, true);
		variables.cacheDir = local.dir;
		return local.dir;
	}

	public string function getCacheFile(sourceTemplate, queryString="") {
		var dir = getCacheDirectory();
		if(right(dir,1) != server.separator.file) dir &= server.separator.file;
		var filename=sourceTemplate&"_"&arguments.queryString;
		var filename=dir&"site"&replace(replace(replace(replace(filename,"=","_","all"),"&","_","all"),".","_","all"),"/","_","all")&".html";
		return filename;
	}

	function dlCacheGet(key) {
		local.t = getTickCount();
		// 1. component variables
		if (structKeyExists(variables.cache, key)) {
			info("reading data from memory [#key#] took #getTickCount()-local.t#ms");
			return variables.cache[key];
		}
		// 2. file
		local.file = getCacheDirectory() & server.separator.file & key & ".json";
		if (fileExists(local.file)) {
			try {
				local.val = deserializeJSON(fileRead(local.file));
				variables.cache[key] = local.val;
				dlCacheWritten()[key] = dlCacheHash(local.val);
				info("reading data from file [#local.file#] took #getTickCount()-local.t#ms");
				return local.val;
			} catch(e) {
				cflog(log:"application",exception:e,type:"error");
			}
		}
		return {};
	}

	function dlCachePut(key, value) {
		variables.cache[key] = value;
		// the same data as in the file (a refresh that found nothing new): only the copy in memory is updated,
		// the file on the shared storage is not written again (its cachedAt stays, a reader refreshes it in the background)
		local.hash = dlCacheHash(value);
		if ((dlCacheWritten()[key] ?: "") == local.hash) return;
		local.file = getCacheDirectory() & server.separator.file & key & ".json";
		local.json = serializeJSON(value);
		lock name="dlCachePut_#key#" type="exclusive" timeout="5" {
			try {
				fileWrite(local.file, local.json);
				dlCacheWritten()[key] = local.hash;
			} catch(e) {
				cflog(log:"application",exception:e,type:"error");
			}
		}
	}

	// key > hash of the data last read from or written to the cache folder
	private struct function dlCacheWritten() {
		if (isNull(variables.dlWritten)) variables.dlWritten = structNew("synchronized");
		return variables.dlWritten;
	}

	// hash of a cache value without the time it was cached at
	private string function dlCacheHash(value) {
		local.v = arguments.value;
		if (isStruct(local.v) && structKeyExists(local.v, "data") && structKeyExists(local.v, "cachedAt")) {
			local.v = structCopy(local.v);
			structDelete(local.v, "cachedAt");
		}
		return hash(serializeJSON(local.v), "MD5");
	}

	// one background refresh per key at a time: each call while a key is stale started one before,
	// and each of them called the repositories and wrote the same file again. A hanging refresh blocks for 5 minutes at most.
	private boolean function dlStartRefresh(key) {
		if (isNull(variables.dlRefreshing)) variables.dlRefreshing = structNew("synchronized");
		local.started = false;
		lock name="dlRefresh_#arguments.key#" type="exclusive" timeout="1" throwOnTimeout="false" {
			local.since = variables.dlRefreshing[arguments.key] ?: 0;
			if (local.since == 0 || (getTickCount() - local.since) > 300000) {
				variables.dlRefreshing[arguments.key] = getTickCount();
				local.started = true;
			}
		}
		return local.started;
	}

	private void function dlEndRefresh(key) {
		if (!isNull(variables.dlRefreshing)) structDelete(variables.dlRefreshing, arguments.key);
	}

	// ── Lucee versions API (cached) ──────────────────────────────────────

	// If any download URL in the detail is a Sonatype snapshot with a build timestamp
	// (…-YYYYMMDD.HHMMSS-N.<ext>), return the epoch ms at which Sonatype purges it — the
	// timestamp date + 89 days (90-day retention, minus a day of safety margin). Returns
	// null when there is no such timestamp (e.g. a release from the permanent CDN), meaning
	// "cache forever".
	private function snapshotUrlExpiry(detail) {
		for (var k in arguments.detail) {
			if (!isSimpleValue(arguments.detail[k])) continue;
			var m = reFind("-([0-9]{8})\.[0-9]{6}-[0-9]+\.", arguments.detail[k], 1, true);
			if (arrayLen(m.pos) >= 2 && m.pos[2] > 0) {
				var ymd = mid(arguments.detail[k], m.pos[2], m.len[2]);
				var d   = createDate(val(mid(ymd, 1, 4)), val(mid(ymd, 5, 2)), val(mid(ymd, 7, 2)));
				return dateAdd("d", 89, d).getTime();
			}
		}
		// no timestamp found → permanent (returns null)
	}

	function getLuceeVersionsDetail(version) {
		if (isNull(arguments.version)) {
			// versions list with stale-while-revalidate (5 min)
			local.cached = dlCacheGet("luceeVersionsList");
			local.data   = local.cached.data ?: [];
			local.age    = structKeyExists(local.cached, "cachedAt") ? dateDiff("n", local.cached.cachedAt, now()) : 999;
			if (!arrayIsEmpty(local.data)) {
				if (local.age >= 5 && dlStartRefresh("luceeVersionsList")) {
					thread action="run" name="refresh-versions-list-#getTickCount()#" {
						local.t = getTickCount();
						try {
							local.list = LuceeVersionsList();
							info("reading data from function LuceeVersionsList() took #getTickCount()-local.t#ms");
							dlCachePut("luceeVersionsList", { data: local.list, cachedAt: now() });
						} catch(e) {
							cflog(log:"application",exception:e,type:"error");
						} finally {
							dlEndRefresh("luceeVersionsList");
						}
					}
				}
				return local.data;
			}
			local.t = getTickCount();
			try {
				local.data = LuceeVersionsList();
				info("reading data from function LuceeVersionsList() took #getTickCount()-local.t#ms");
				dlCachePut("luceeVersionsList", { data: local.data, cachedAt: now() });
			} catch(e) {
				local.data = [];
				cflog(log:"application",exception:e,type:"error");
			}
			return local.data;
		} else {
			// single version detail. Releases are immutable → cache forever. A snapshot resolves
			// to a Sonatype timestamped URL (lucee-<ver>-YYYYMMDD.HHMMSS-N.<ext>) that Sonatype
			// purges ~90 days after that timestamp, so cache only until (timestamp + 89 days) and
			// re-resolve after that rather than serving a URL that is about to 404.
			local.key    = "luceeVerDetail_" & arguments.version;
			local.cached = dlCacheGet(local.key);
			if (!isEmpty(local.cached) && structKeyExists(local.cached, "data")
				&& (!structKeyExists(local.cached, "expiresAt") || now().getTime() < local.cached.expiresAt))
				return local.cached.data;
			local.t = getTickCount();
			try {
				local.detail = LuceeVersionsDetail(arguments.version);
				info("reading data from function LuceeVersionsDetail(#arguments.version#) took #getTickCount()-local.t#ms");
				local.entry = { data: local.detail };
				local.exp   = snapshotUrlExpiry(local.detail);
				if (!isNull(local.exp)) local.entry.expiresAt = local.exp;
				dlCachePut(local.key, local.entry);
				return local.detail;
			} catch(e) {
				cflog(log:"application",exception:e,type:"error");
				return {};
			}
		}
	}

	// ── LuceeExtension API (cached) ─────────────────────────────────────

	function getLuceeExtension(groupId, artifactId, version, download=false) {
		if (isNull(arguments.artifactId)) {
			// artifact list for group — 10-min stale-while-revalidate
			local.key    = "extArtifacts_" & arguments.groupId;
			local.cached = dlCacheGet(local.key);
			local.data   = local.cached.data ?: [];
			local.age    = structKeyExists(local.cached, "cachedAt") ? dateDiff("n", local.cached.cachedAt, now()) : 999;
			if (!arrayIsEmpty(local.data)) {
				if (local.age >= 10 && dlStartRefresh(local.key)) {
					thread action="run" name="refresh-extartifacts-#arguments.groupId#-#getTickCount()#"
						gid=arguments.groupId ckey=local.key {
						local.t = getTickCount();
						try {
							local.list = LuceeExtension(attributes.gid);
							info("reading data from function LuceeExtension(#attributes.gid#) took #getTickCount()-local.t#ms");
							// never cache an empty result: 0 artifacts means the scan failed, not that the group is empty
							if (!arrayIsEmpty(local.list)) dlCachePut(attributes.ckey, { data: local.list, cachedAt: now() });
						} catch(e) {
							cflog(log:"application",exception:e,type:"error");
						} finally {
							dlEndRefresh(attributes.ckey);
						}
					}
				}
				return local.data;
			}
			local.t = getTickCount();
			try {
				local.data = LuceeExtension(arguments.groupId);
				info("reading data from function LuceeExtension(#arguments.groupId#) took #getTickCount()-local.t#ms");
				// never cache an empty result: 0 artifacts means the scan failed, not that the group is empty
				if (!arrayIsEmpty(local.data)) dlCachePut(local.key, { data: local.data, cachedAt: now() });
			} catch(e) {
				local.data = [];
				cflog(log:"application",exception:e,type:"error");
			}
			return local.data;

		} else if (isNull(arguments.version)) {
			// version list for artifact — 10-min stale-while-revalidate, alpha-filtered and sorted desc
			local.key    = "extver_" & arguments.groupId & "_" & arguments.artifactId;
			local.cached = dlCacheGet(local.key);
			local.data   = local.cached.data ?: [];
			local.age    = structKeyExists(local.cached, "cachedAt") ? dateDiff("n", local.cached.cachedAt, now()) : 999;
			if (!arrayIsEmpty(local.data)) {
				if (local.age >= 10 && dlStartRefresh(local.key)) {
					thread action="run" name="refresh-extver-#arguments.groupId#-#arguments.artifactId#-#getTickCount()#"
						gid=arguments.groupId aid=arguments.artifactId ckey=local.key {
						local.t = getTickCount();
						try {
							local.list = LuceeExtension(attributes.gid, attributes.aid);
							info("reading data from function LuceeExtension(#attributes.gid#,#attributes.aid#) took #getTickCount()-local.t#ms");
							local.na = local.list.filter(function(v) { return !findNoCase("-alpha", lCase(v)); });
							if (!arrayIsEmpty(local.na)) local.list = local.na;
							arraySort(local.list, function(a,b) { return versionCompare(b,a); });
							// never cache an empty result: 0 versions means the scan failed, not that the extension has none
							if (!arrayIsEmpty(local.list)) dlCachePut(attributes.ckey, { data: local.list, cachedAt: now() });
						} catch(e) {
							cflog(log:"application",exception:e,type:"error");
						} finally {
							dlEndRefresh(attributes.ckey);
						}
					}
				}
				return local.data;
			}
			local.t = getTickCount();
			try {
				local.data = LuceeExtension(arguments.groupId, arguments.artifactId);
				info("reading data from function LuceeExtension(#arguments.groupId#,#arguments.artifactId#) took #getTickCount()-local.t#ms");
				local.na = local.data.filter(function(v) { return !findNoCase("-alpha", lCase(v)); });
				if (!arrayIsEmpty(local.na)) local.data = local.na;
				arraySort(local.data, function(a,b) { return versionCompare(b,a); });
				// never cache an empty result: 0 versions means the scan failed, not that the extension has none
				if (!arrayIsEmpty(local.data)) dlCachePut(local.key, { data: local.data, cachedAt: now() });
			} catch(e) {
				local.data = [];
				cflog(log:"application",exception:e,type:"error");
			}
			return local.data;

		} else {
			// version detail — immutable, cache indefinitely.
			// download=false and download=true share this cache entry, but only download=true
			// carries "metadata" (name, description, image, MinCoreVersion). A cached
			// download=false entry must not satisfy a download=true call, otherwise the
			// metadata is never read and the caller gets an empty struct forever.
			local.key    = "extdata_" & arguments.groupId & "_" & arguments.artifactId & "_" & arguments.version;
			local.cached = dlCacheGet(local.key);
			if (!isEmpty(local.cached) && (!arguments.download || !isEmpty(local.cached.metadata ?: {}))) return local.cached;
			local.t = getTickCount();
			try {
				local.meta = LuceeExtension(arguments.groupId, arguments.artifactId, arguments.version, arguments.download);
				info("reading data from function LuceeExtension(#arguments.groupId#,#arguments.artifactId#,#arguments.version#,#arguments.download#) took #getTickCount()-local.t#ms");
				if (structKeyExists(local.meta, "metadata") && len(local.meta.metadata.image ?: "")) {
					// resolve a relative "./...-logo.png" (maven logo artifact) against the .lex dir first
					local.meta.metadata.image = resolveRelativeImage(arguments.groupId, arguments.artifactId, local.meta.metadata.image, local.meta.lex ?: (local.meta.pom ?: ""));
					local.meta.metadata.image = toImageReference(arguments.groupId, arguments.artifactId, local.meta.metadata.image);
				}
				// never cache a detailed result without metadata: it means the read failed
				if (!arguments.download || !isEmpty(local.meta.metadata ?: {})) dlCachePut(local.key, local.meta);
				return local.meta;
			} catch(e) {cflog(log:"application",exception:e,type:"error"); return {}; }
		}
	}

	// ── LuCLI (lucli.lucee.org) ──────────────────────────────────────────

	// Base URL of the LuCLI download host. Default: https://lucli.lucee.org/
	public string function lucliBaseUrl() {
		var base = trim(server.system.environment.LUCLI_URL ?: "");
		if (!len(base)) base = "https://lucli.lucee.org/";
		if (right(base, 1) != "/") base &= "/";
		return base;
	}

	private boolean function isLucliVersion(v) {
		return len(arguments.v) <= 64 && reFind("^[0-9]+(\.[0-9]+){1,3}(-[A-Za-z0-9]+)?$", arguments.v) > 0;
	}

	private boolean function isLucliFile(f) {
		return len(arguments.f) <= 128 && reFind("^[A-Za-z0-9][A-Za-z0-9._-]*$", arguments.f) > 0;
	}

	// Fetch and sanitize https://lucli.lucee.org/versions.json. Returns {} when the host is
	// unreachable or the answer is not what we expect, so callers can simply hide the section.
	private struct function fetchLucliVersions() {
		try {
			http url=this.LUCLI_URL & "versions.json" method="get" timeout="5" redirect="true" result="local.res";
			if (val(local.res.status_code) != 200) return {};
			local.raw = deserializeJSON(local.res.fileContent);
			if (!isStruct(local.raw) || !isArray(local.raw.releases ?: "")) return {};
			local.out = { latestRelease: "", latestSnapshot: "", releases: [], snapshots: [] };
			for (local.r in local.raw.releases) {
				if (!isStruct(local.r) || !isLucliVersion(local.r.version ?: "")) continue;
				local.assets = [];
				for (local.a in (local.r.assets ?: [])) {
					if (isSimpleValue(local.a) && isLucliFile(local.a)) arrayAppend(local.assets, local.a);
				}
				arrayAppend(local.out.releases, {
					version:    local.r.version,
					prerelease: (local.r.prerelease ?: false) ? true : false,
					assets:     local.assets
				});
			}
			if (arrayIsEmpty(local.out.releases)) return {};
			// the newest final release; the host already orders them newest first
			local.latest = local.raw.latestRelease ?: "";
			if (!isLucliVersion(local.latest) || !arrayFind(local.out.releases.map(function(r) { return r.version; }), local.latest)) {
				local.latest = "";
				for (local.r in local.out.releases) {
					if (!local.r.prerelease) { local.latest = local.r.version; break; }
				}
			}
			local.out.latestRelease = local.latest;
			for (local.sn in (local.raw.snapshots ?: [])) {
				if (isStruct(local.sn) && isLucliVersion(local.sn.version ?: "")) arrayAppend(local.out.snapshots, local.sn.version);
			}
			local.ls = local.raw.latestSnapshot ?: "";
			local.out.latestSnapshot = isLucliVersion(local.ls) ? local.ls : (arrayLen(local.out.snapshots) ? local.out.snapshots[1] : "");
			return local.out;
		} catch(e) {
			cflog(log:"application", exception:e, type:"error");
			return {};
		}
	}

	// Fetch, and on success store in the cache. After a failure nothing is fetched again for a
	// minute, so an unreachable host cannot slow down every request.
	private struct function refreshLucliVersions() {
		if (!isNull(variables.lucliFailedAt) && (getTickCount() - variables.lucliFailedAt) < 60000) return {};
		local.t    = getTickCount();
		local.data = fetchLucliVersions();
		if (structIsEmpty(local.data)) {
			variables.lucliFailedAt = getTickCount();
			info("reading data from #this.LUCLI_URL#versions.json failed");
			return {};
		}
		structDelete(variables, "lucliFailedAt");
		info("reading data from #this.LUCLI_URL#versions.json took #getTickCount()-local.t#ms");
		dlCachePut("lucliVersions", { data: local.data, cachedAt: now() });
		return local.data;
	}

	// LuCLI releases and snapshots: { latestRelease, latestSnapshot, releases[], snapshots[] }.
	// Memory > file > fetch, stale-while-revalidate (5 min). Returns {} when there is no data at all.
	function getLucliVersions() {
		local.cached = dlCacheGet("lucliVersions");
		local.data   = local.cached.data ?: {};
		local.age    = structKeyExists(local.cached, "cachedAt") ? dateDiff("n", local.cached.cachedAt, now()) : 999;
		if (!structIsEmpty(local.data)) {
			if (local.age >= 5 && dlStartRefresh("lucliVersions")) {
				thread action="run" name="refresh-lucli-versions-#getTickCount()#" {
					try {
						refreshLucliVersions();
					} catch(e) {
						cflog(log:"application", exception:e, type:"error");
					} finally {
						dlEndRefresh("lucliVersions");
					}
				}
			}
			return local.data;
		}
		return refreshLucliVersions();
	}

	// the release struct for a version (the latest final release when version is empty), {} if unknown
	function getLucliRelease(data, version="") {
		local.ver = len(arguments.version) ? arguments.version : (arguments.data.latestRelease ?: "");
		for (local.r in (arguments.data.releases ?: [])) {
			if (local.r.version == local.ver) return local.r;
		}
		return {};
	}

	// Download links of one release, only for files that exist on that release. Every URL goes through
	// the LuCLI host: [ { key, label, url, group } ] — group is "popular" or "other".
	function lucliLinks(required struct release) {
		local.v     = arguments.release.version;
		local.base  = this.LUCLI_URL & "releases/" & local.v & "/";
		local.has   = {};
		for (local.a in arguments.release.assets) local.has[local.a] = true;
		local.defs = [
			{ key:"macos",     label:"macOS",             file:"lucli-#local.v#-macos",     group:"popular" },
			{ key:"linux",     label:"Linux",             file:"lucli-#local.v#-linux",     group:"popular" },
			{ key:"windows",   label:"Windows (.exe)",    file:"lucli-#local.v#.exe",       group:"popular" },
			{ key:"bat",       label:"Windows (.bat)",    file:"lucli-#local.v#.bat",       group:"popular" },
			{ key:"jar",       label:"lucli.jar",         file:"lucli-#local.v#.jar",       group:"popular" },
			{ key:"zip",       label:"Windows (zip)",     file:"lucli-windows.zip",         group:"other" },
			{ key:"checksums", label:"SHA-256 checksums", file:"checksums_sha256.txt",      group:"other" },
			{ key:"notes",     label:"Release notes",     file:"RELEASE.md",                group:"other" }
		];
		local.out = [];
		for (local.d in local.defs) {
			if (!structKeyExists(local.has, local.d.file)) continue;
			// the .bat launcher was replaced by the .exe, only show it when there is no .exe
			if (local.d.key == "bat" && structKeyExists(local.has, "lucli-#local.v#.exe")) continue;
			arrayAppend(local.out, { key:local.d.key, label:local.d.label, url:local.base & local.d.file, group:local.d.group });
		}
		return local.out;
	}

	// A release is worth listing when it has at least one runnable download.
	function lucliHasDownloads(required struct release) {
		for (local.l in lucliLinks(arguments.release)) {
			if (local.l.group == "popular") return true;
		}
		return false;
	}

	// Download links of a snapshot. Without a version: the stable "latest" URLs.
	function lucliSnapshotLinks(version="") {
		local.latest = !len(arguments.version);
		local.base   = this.LUCLI_URL & "snapshots/" & (local.latest ? "latest" : arguments.version) & "/";
		local.n      = local.latest ? "lucli-snapshot" : "lucli-" & arguments.version;
		return [
			{ key:"macos",     label:"macOS",             url:local.base & local.n & "-macos" },
			{ key:"linux",     label:"Linux",             url:local.base & local.n & "-linux" },
			{ key:"windows",   label:"Windows (.exe)",    url:local.base & local.n & ".exe" },
			{ key:"jar",       label:"lucli.jar",         url:local.base & local.n & ".jar" },
			{ key:"checksums", label:"SHA-256 checksums", url:local.base & "SHA256SUMS" }
		];
	}

	// Install one-liners: [ { id, label, cmd, primary } ]. Pass a version to pin it.
	function lucliInstallCommands(version="") {
		local.pin = len(arguments.version);
		local.v   = arguments.version;
		return [
			{ id:"sh", primary:true, label:"macOS / Linux",
				cmd: local.pin ? "curl -LsSf #this.LUCLI_SITE#install.sh | LUCLI_VERSION=#local.v# sh" : "curl -LsSf #this.LUCLI_SITE#install.sh | sh" },
			{ id:"ps", primary:true, label:"Windows (PowerShell)",
				cmd: local.pin
					? 'powershell -ExecutionPolicy Bypass -NoProfile -Command "& { $env:LUCLI_VERSION=''#local.v#''; irm #this.LUCLI_SITE#install.ps1 | iex }"'
					: 'powershell -ExecutionPolicy Bypass -NoProfile -Command "irm #this.LUCLI_SITE#install.ps1 | iex"' },
			{ id:"brew", primary:false, label:"Homebrew",
				cmd: "brew tap cybersonic/tap" & chr(10) & "brew install lucli" },
			{ id:"scoop", primary:false, label:"Scoop",
				cmd: "scoop bucket add cybersonic https://github.com/cybersonic/scoop-bucket.git" & chr(10) & "scoop install lucli" },
			{ id:"docker", primary:false, label:"Docker",
				cmd: "docker run --interactive markdrew/lucli:" & (local.pin ? local.v : "latest") & " repl" },
			{ id:"apt", primary:false, label:"APT (Debian / Ubuntu)",
				cmd: "curl -fsSL #this.LUCLI_SITE#apt/gpg.key | sudo tee /usr/share/keyrings/lucli-archive-keyring.asc >/dev/null" & chr(10)
					& 'echo "deb [arch=amd64 signed-by=/usr/share/keyrings/lucli-archive-keyring.asc] #this.LUCLI_SITE#apt stable main" | sudo tee /etc/apt/sources.list.d/lucli.list >/dev/null' & chr(10)
					& "sudo apt update" & chr(10) & "sudo apt install -y lucli" }
		];
	}

	// ── Cache warmup ─────────────────────────────────────────────────────

	function warmup() {
		thread action="run" name="cache-warmup" {
			try {
				// Restore extension logos to the webroot; the webroot is wiped on redeploy,
				// but cached metadata keeps referencing /logo-*.png (only the cache dir persists)
				try {
					local.restored = 0;
					for (local.png in directoryList(getCacheDirectory(), false, "path", "logo-*.png")) {
						local.target = "/var/www/" & getFileFromPath(local.png);
						if (!fileExists(local.target)) {
							fileCopy(local.png, local.target);
							local.restored++;
						}
					}
					if (local.restored) info("cache warm: restored #local.restored# extension logo(s) to webroot");
				} catch(e) {
					info("cache warm fail: logo restore — #e.message#");
				}

				// Lucee versions list
				try {
					local.versions = getLuceeVersionsDetail();
					info("cache warm: luceeVersionsList (#arrayLen(local.versions)# versions)");
				} catch(e) {
					info("cache warm fail: luceeVersionsList — #e.message#");
				}

				// LuCLI releases
				try {
					local.lucli = getLucliVersions();
					info("cache warm: lucliVersions (#arrayLen(local.lucli.releases ?: [])# releases)");
				} catch(e) {
					info("cache warm fail: lucliVersions — #e.message#");
				}

				// Extension metadata (name, image, latest version)
				for (local.groupId in ["org.lucee", "io.forgebox"]) {
					try {
						local.artifacts  = getLuceeExtension(local.groupId);
						local.metaMapKey = "extMetaMap_" & local.groupId;
						local.metaMap    = dlCacheGet(local.metaMapKey);
						if (isEmpty(local.metaMap)) local.metaMap = {};

						arrayEach(local.artifacts, function(artifactId) {
							if (structKeyExists(metaMap, artifactId)) return;
							try {
								local.vers = getLuceeExtension(groupId, artifactId);
								if (arrayIsEmpty(local.vers)) return;
								local.pickVer = local.vers[1];
								local.meta    = getLuceeExtension(groupId, artifactId, local.pickVer, true);
								local.entry   = {
									displayName:   local.meta.metadata.name  ?: "",
									image:         local.meta.metadata.image ?: "",
									latestVersion: local.pickVer,
									cachedAt:      now()
								};
								local.verMapKey = "extVerMap_" & groupId & "_" & artifactId;
								local.verMap    = dlCacheGet(local.verMapKey);
								if (isEmpty(local.verMap)) local.verMap = {};
								if (!structKeyExists(local.verMap, local.pickVer)) {
									local.verMap[local.pickVer] = {
										version:      local.meta.version      ?: local.pickVer,
										lastModified: local.meta.lastModified ?: "",
										type:         !findNoCase("-", local.pickVer) ? "release" : listLast(lCase(local.pickVer), "-"),
										minCore:      local.meta.metadata.MinCoreVersion ?: ""
									};
									dlCachePut(local.verMapKey, local.verMap);
								}
								lock name="extMetaMap_#groupId#" type="exclusive" timeout="10" {
									metaMap[artifactId] = local.entry;
								}
								info("cache warm: #groupId#:#artifactId# (#local.pickVer#)");
							} catch(e) {
								info("cache warm fail: #groupId#:#artifactId# — #e.message#");
							}
						}, false); // serial on purpose: each LuceeExtension() call scans 4 mirrors
						            // concurrently and downloads the version .pom/.lex. Fanning these out
						            // in parallel saturates Lucee's in-JVM HTTP client (the mirrors
						            // themselves don't rate-limit), so scans time out and the BIF returns —
						            // and internally caches — an empty version list. Serial keeps
						            // client-side concurrency bounded so a cold warmup resolves cleanly.

						dlCachePut(metaMapKey, metaMap);
						info("cache warm: extMetaMap_#groupId# (#structCount(metaMap)# extensions)");
					} catch(e) {
						info("cache warm fail: group #local.groupId# — #e.message#");
					}
				}
			} catch(e) {
				info("cache warmup failed: #e.message#");
			}
		}
	}

	function info(msg) {
		cflog(log:"application",type:"info",text:msg);
	}
}
