component accessors=true {

	property name="s3root"                type="string" default="";
	// LDEV-6789: extensions published only to the Maven layout (<mavenRoot>/<artifactId>/<version>/<artifactId>-<version>.lex)
	property name="mavenRoot"             type="string" default="";
	property name="mavenCdnUrl"           type="string" default="";
	// LDEV-6789: extensions published to Maven repositories (Central, snapshots, Lucee repository), see MavenExtensionSource
	property name="mavenSource"           type="any";
	property name="fetchThreads"          type="numeric" default=5; // extension files downloaded and read at the same time
	// LDEV-6795: serve the extensions that only exist in the flat S3 bucket (no copy in the Maven layout)? Maven is served first
	// either way. This is the fallback to the old flat files, to be switched off once everything is in the Maven layout.
	property name="flatFallback"          type="boolean" default=true;
	// STORAGE=maven: only the Maven repositories, no flat bucket at all (no listing, no fallback, no flat download url).
	// s3root is then a folder of the local disk, where the extension meta and state files are kept.
	property name="mavenOnly"             type="boolean" default=false;
	// LDEV-6795: minimum core version needed to load an extension packaged for Maven (no jars folder, see _probePackaging),
	// empty: no such minimum, the min core version of the manifest is all there is
	property name="mavenOnlyMinCore"      type="string" default="";
	// LDEV-6795: how many extension files without a known packaging are read per load, only done when mavenOnlyMinCore is set
	property name="packagingBackfillMax"  type="numeric" default=200;
	// seconds the loaded extension meta (and the Maven listing it is built from) is served before it is rebuilt in the
	// background, stale data is served while that runs. 0: only rebuilt by loadMeta() / flush (the old behaviour)
	property name="metaTtl"               type="numeric" default=0;
	property name="extensionMeta"         type="query";
	property name="extensionVersions"     type="struct";
	property name="bundleDownloadService" type="any";
	// opt-in: logos of the listing scaled to fit this size ("260x100"), empty: the logos as they are, see LogoThumbnails
	property name="listingLogoMaxSize"    type="string" default="";
	// public logo URL of an extension, same pattern as Lucee 8 ExtensionProvider.toArtifactImageUrl():
	// {base}{group}-{artifact}.png with dots turned into dashes. Empty: the URL is never used.
	// Override at construction (ARTIFACTS_URL in Application.cfc).
	property name="artifactLogoBaseUrl"   type="string" default="https://artifacts.lucee.org/";
	// tests: a struct of url > boolean, or an object with exists(url). When set, no HTTP is made.
	property name="artifactLogoProbe"     type="any";

	// LDEV-6789: file name > path relative to mavenRoot, for the files that are not in the flat bucket
	variables._mavenPaths   = {};
	// LDEV-6789: file name > { artifact, version, repos } for the files that are only available from a Maven repository
	variables._mavenRemote  = {};
	// LDEV-6789: what was found out about the maven files, kept in <s3root>/extensions-maven.json so it survives a restart
	//   skipped:     maven files found to be known already (same id and version), not downloaded again
	//   artifactIds: artifact > extension id, so known versions can be skipped without downloading the file
	variables._mavenState        = { skipped={}, artifactIds={}, versions={} };
	variables._mavenStateLoaded  = false;
	variables._mavenStateChanged = false;
	variables._fetchBatchSize    = 20;
	// LDEV-6795: the extension meta as it is served (flat fallback and effective min core applied), set by loadMeta()
	variables._served            = "";
	// LDEV-6795: file name > number of times it was served from the flat bucket although a Maven source is configured
	variables._flatHits          = StructNew( "sync" );
	// Maven only: startup lists only latest (and release if different) per artifact
	variables._wantAllRemoteVersions    = false;
	variables._allRemoteVersionsLoaded  = false;
	variables._pendingRemoteFiles       = [];
	// artifact > { version = [ repo urls ] } from the last Maven listing, used to fill `older`
	variables._mavenVersions            = {};
	// when the meta was last loaded (GetTickCount), and the background refresh of it, see refreshIfStale()
	variables._metaLoadedAt             = 0;
	variables._metaRefreshing           = false;
	variables._metaRefreshStarted       = 0;
	variables._metaRefreshMaxMs         = 900000; // a refresh that has not finished after this is not waited for any longer
	variables._lockId                   = "ext-meta-" & CreateUUID();
	// single flight: only one loadMeta() lists the repositories at a time, the others wait for its result
	variables._loadInFlight             = false;
	variables._loadStarted              = 0;
	variables._lastListedAll            = false;
	// versions asked for that no repository has (id|version > GetTickCount until which that is not looked up again)
	variables._remoteMisses             = {};
	variables._remoteMissTtlMs          = 300000;
	variables._remoteMissMax            = 5000;
	// file name > { fetched, artifact, version, repos }: versions fetched on demand while a meta load was running,
	// added to the meta by that load (or the next one)
	variables._pendingRemote            = {};
	// existence of public artifact logo URLs, checked only while the meta is built, never on a listing request
	variables._artifactLogoCache        = StructNew( "sync" );
	variables._artifactLogoExistsTtl    = 86400; // seconds, a file that is there stays there
	variables._artifactLogoMissingTtl   = 300;   // seconds, a missing file is only cached briefly
	variables._artifactLogoHeadTimeout  = 5;

	// changes whenever what is served changes (see reset()), unique per reader so a reload never reuses a generation
	variables._readerId         = CreateUUID();
	variables._metaGeneration   = 0;

	reset();

	function reset() {
		variables._simpleCache    = StructNew( "max:100" );
		variables._metaGeneration = ( variables._metaGeneration ?: 0 ) + 1;
		// derived from what is served, see coreVersionBucket()
		variables._coreThresholdList = "";
		variables._bucketMemo     = StructNew( "synchronized" );
	}

	/**
	 * Identifies the served meta: a new value after every change of it (load, refresh, a version fetched on demand).
	 * Caches of anything built from the meta compare it to know when they are out of date.
	 */
	public string function getMetaGeneration() {
		return variables._readerId & "-" & variables._metaGeneration;
	}

	/**
	 * The listing for a core version only depends on which of the min core versions of the served extensions that
	 * core version satisfies (see _filterByCoreVersion and _fillOlderFromMavenVersions). Core versions that satisfy
	 * the same ones get the same listing, this returns the same bucket for them. A core version that is not of the
	 * form a.b.c.d is a bucket of its own, so it is answered exactly as before.
	 */
	public string function coreVersionBucket( string coreVersion="" ) {
		var cv = Trim( arguments.coreVersion );

		if ( !Len( cv ) ) {
			return "any";
		}

		var memo = variables._bucketMemo;
		if ( StructKeyExists( memo, cv ) ) {
			return memo[ cv ];
		}

		var v      = ListToArray( cv, "." );
		var bucket = "raw-" & cv;

		if ( ArrayLen( v ) >= 4 ) {
			try {
				var sig = "";
				for ( var threshold in _coreThresholds() ) {
					sig &= services.VersionUtils::checkVersionGTE( threshold, v[ 1 ], v[ 2 ], v[ 3 ], v[ 4 ] ) ? "1" : "0";
				}
				bucket = "b" & Len( sig ) & "-" & LCase( Hash( sig, "MD5" ) );
			} catch ( any e ) {
				bucket = "raw-" & cv;
			}
		}

		if ( StructCount( memo ) < 5000 ) {
			memo[ cv ] = bucket;
		}

		return bucket;
	}

	// the distinct min core versions of what is served, in a stable order
	private array function _coreThresholds() {
		if ( IsArray( variables._coreThresholdList ) ) {
			return variables._coreThresholdList;
		}

		var seen   = {};
		var served = _getServed();
		for ( var i=1; i<=QueryRecordCount( served ); i++ ) {
			var minCore = Trim( served.minCoreVersion[ i ] );
			if ( Len( minCore ) ) {
				seen[ minCore ] = true;
			}
		}
		var thresholds = StructKeyArray( seen );
		ArraySort( thresholds, "textnocase" );
		variables._coreThresholdList = thresholds;

		return thresholds;
	}

	// the settings change what is served, so when the meta is loaded already, what is served is rebuilt
	function setFlatFallback( required boolean flatFallback ) {
		variables.flatFallback = arguments.flatFallback;
		_settingsChanged();
	}

	function setMavenOnlyMinCore( required string mavenOnlyMinCore ) {
		variables.mavenOnlyMinCore = Trim( arguments.mavenOnlyMinCore );
		_settingsChanged();
	}

	/**
	 * LDEV-6795: how often files were served from the flat bucket (fallback) since this reader was created,
	 * by file name. Only counts when a Maven source is configured.
	 */
	public struct function getFlatFallbackHits() {
		return Duplicate( variables._flatHits );
	}

	/**
	 * (Re)builds the extension meta. Single flight: a call while another one runs (a cold start, the background
	 * refresh, a flush and a version that is asked for, all at once) waits for that one and gets its result, rather
	 * than listing every repository again.
	 */
	function loadMeta( query srcMeta ) {
		if ( !IsNull( arguments.srcMeta ) ) {
			return _loadMeta( arguments.srcMeta );
		}

		var leader = false;

		lock name="#variables._lockId#-flight" type="exclusive" timeout=10 throwOnTimeout=false {
			if ( !variables._loadInFlight || ( GetTickCount() - variables._loadStarted ) > variables._metaRefreshMaxMs ) {
				variables._loadInFlight = true;
				variables._loadStarted  = GetTickCount();
				leader = true;
			}
		}

		if ( !leader ) {
			var deadline = GetTickCount() + variables._metaRefreshMaxMs;
			while ( variables._loadInFlight && GetTickCount() < deadline ) {
				sleep( 50 );
			}
			return variables.extensionMeta ?: _getEmptyExtensionsQuery();
		}

		try {
			return _loadMeta();
		} finally {
			variables._loadInFlight = false;
		}
	}

	private function _loadMeta( query srcMeta ) {
		lock type="exclusive" name="readExtMeta" timeout=0 {
			// the file is only read when nothing is loaded yet (startup), a refresh works on a copy of the loaded meta
			var meta           = isQuery( arguments.srcMeta ) ? arguments.srcMeta
				: ( IsQuery( variables.extensionMeta ?: "" ) ? Duplicate( variables.extensionMeta ) : _readExistingMetaFileFromS3() );
			_ensureColumns( meta );
			var existingByFile = _mapExtensionQueryByFilename( meta );
			var lexFiles       = _listLexFilesFromBucket();
			var mavenFiles     = _listMavenLexFiles();
			var remoteFiles    = _listRemoteMavenFiles();
			var metaChanged    = false;
			var timeoutSecs    = 600;
			var rebuild        = meta.recordCount == 0;

			if (meta.recordcount == 0){ 
				// rebuilding the index takes a while as all extensions need to be re-downloaded and processed
				timeoutSecs = Max( 600, ( lexFiles.recordcount + ArrayLen( mavenFiles.files ) + ArrayLen( remoteFiles.files ) ) * 4 ); // was the string "n*4", which can't be cast to a number
				setting requesttimeout=timeoutSecs;
			}

			for( var lexFile in lexFiles ) {
				var isNewToUs = !StructKeyExists( existingByFile, lexFile.name )
				if ( isNewToUs ) {
					_addLexFile( lexFile.name, meta );
					metaChanged = true;
				}
			}

			var knownNames = _namesFromListing( lexFiles );

			// LDEV-6789: extensions are published to Maven only, add what the flat bucket doesn't have
			// the files of the Maven folder of our bucket come first, so they are preferred over the ones of the Maven repositories
			var candidates = _mavenCandidates( mavenFiles.files, remoteFiles.files );

			if ( StructCount( candidates ) ) {
				metaChanged = _addMavenCandidates( meta, candidates, knownNames, timeoutSecs, rebuild ) || metaChanged;
				// every version the repositories list, not only the ones downloaded now (Maven only: the newest of
				// each type), so the older rows of the meta are still served and can be downloaded
				_setMavenLocations( _withListedVersions( candidates ), mavenFiles.complete, remoteFiles.complete, meta );
				for ( var name in candidates ) {
					knownNames[ name ] = true;
				}
			} else {
				if ( mavenFiles.complete ) {
					variables._mavenPaths = {};
				}
				if ( remoteFiles.complete ) {
					variables._mavenRemote = {};
				}
			}

			// protect from disaster of accidentally not fetching the lex files
			// (and from dropping the maven extensions when the maven sources could not be listed)
			if ( QueryRecordCount( lexFiles ) > 100 && mavenFiles.complete && remoteFiles.complete ) {
				metaChanged = _removeRedundantExtensions( meta, knownNames ) || metaChanged;
			}

			// LDEV-6795: the packaging of the files we don't know it of yet (only needed with a min core version for Maven)
			metaChanged = _backfillPackaging( meta ) || metaChanged;

			// versions fetched on demand while this load ran
			metaChanged = _addPendingRemote( meta ) || metaChanged;

			// a public artifact logo URL instead of the stored base64, when that file is there. Done here
			// so already persisted meta is updated without downloading the lex files again. The check is
			// cached and happens only while the meta is built, not on listing or detail requests.
			metaChanged = _preferArtifactLogoUrls( meta ) || metaChanged;

			if ( metaChanged ) {
				QuerySort( meta, "id,versionSortable", "asc,desc" );
				_writeMetaFileToS3( meta );
			}

			setExtensionMeta( meta );
			_buildServed();
			setExtensionVersions( _createExtensionAndVersionMap() );
			reset();
			variables._metaLoadedAt = GetTickCount();
			if ( IsObject( getMavenSource() ?: "" ) ) {
				try {
					getMavenSource().saveState();
				} catch ( any e ) {
					SystemOutput( "Maven source state could not be saved: #e.message#", true );
				}
			}
			if ( !remoteFiles.complete && getMetaTtl() > 60 ) {
				// part of the repositories could not be read: try again in a minute, not only after the full TTL
				variables._metaLoadedAt -= ( getMetaTtl() - 60 ) * 1000;
			}
			_logFallbackSummary( meta );
			// zip:// extracts whole archives under temp/compress and does not
			// clean them up; any leftover from a fallback path is removed here
			_cleanupCompressTemp();
			return meta;
		}

		variables.extensionMeta ?: _getEmptyExtensionsQuery();
	}

	/**
	 * Is the loaded meta older than metaTtl? Never with metaTtl=0 or when nothing is loaded yet.
	 */
	public boolean function isMetaStale() {
		if ( getMetaTtl() <= 0 || !IsQuery( variables.extensionMeta ?: "" ) ) {
			return false;
		}

		return ( GetTickCount() - variables._metaLoadedAt ) >= getMetaTtl() * 1000;
	}

	/**
	 * Rebuilds the meta when it is stale (see metaTtl): in a background thread (the stale meta is served in the
	 * meantime), or with wait=true on this request (the listing cache does that, it refreshes in the background
	 * itself). Only one background refresh runs at a time.
	 */
	public void function refreshIfStale( boolean wait=false, boolean force=false ) {
		if ( !arguments.force && !isMetaStale() ) {
			return;
		}

		if ( arguments.wait ) {
			loadMeta();
			return;
		}

		var start = false;

		lock name="#variables._lockId#-refresh" type="exclusive" timeout=5 throwOnTimeout=false {
			if ( !variables._metaRefreshing || ( GetTickCount() - variables._metaRefreshStarted ) > variables._metaRefreshMaxMs ) {
				variables._metaRefreshing     = true;
				variables._metaRefreshStarted = GetTickCount();
				start = true;
			}
		}

		if ( !start ) {
			return;
		}

		thread name="ext-meta-refresh-#CreateUUID()#" action="run" {
			try {
				setting requesttimeout=600;
				loadMeta();
			} catch ( any e ) {
				SystemOutput( "Extension meta refresh failed: #e.message#", true );
			} finally {
				variables._metaRefreshing = false;
			}
		}
	}

	public function list(
		  required string  type         = "all"
		,          boolean flush        = false
		,          boolean withLogo     = false
		,          boolean all          = false
		,          string  coreVersion  = ""
	) {
		var cacheKey = "list-"
			& ( arguments.withLogo ? "wl" : "nl" )
			& "_" & arguments.type
			& ( arguments.all ? "_all" : "" )
			& "_" & arguments.coreVersion;

		if ( !arguments.flush ) {
			// stale: served as it is, rebuilt in the background
			refreshIfStale();
		}

		if ( arguments.flush || !StructKeyExists( variables._simpleCache, cacheKey ) ) {
			if ( arguments.all && getMavenOnly() ) {
				_ensureAllRemoteVersions();
			} else if ( !IsQuery( variables.extensionMeta ?: "" ) || arguments.flush ) {
				loadMeta();
			}

			var extensions = Duplicate( _getServed() );

			// LDEV-6789: filter by release type first, so the version an extension is listed with is the newest one of
			// that type (the newest final for "release"), and its older versions are of that type too
			if ( arguments.type != "all" ) {
				_filterByReleaseType( extensions, arguments.type );
			}

			if ( !arguments.all ) {
				extensions = _stripAllButLatestVersions( extensions );
				// After grouping to latest version, sort by name (case-insensitive, and versionSortable desc for tie-breaker)
				QuerySort( extensions, function( row1, row2 ) {
					var nameCompare = compareNoCase( row1.name, row2.name );
					if ( nameCompare != 0 ) return nameCompare;
					// Tie-breaker: sort by versionSortable descending
					if ( row1.versionSortable > row2.versionSortable ) return -1;
					if ( row1.versionSortable < row2.versionSortable ) return 1;
					return 0;
				} );
			}

			// Keep a row when an older version of the meta fits the core, even if the latest does not (that version
			// is then the one listed). Maven-only versions are attached after this, see _fillOlderFromMavenVersions.
			if ( len( arguments.coreVersion ) ) {
				if ( arguments.all ) {
					extensions = _filterByCoreVersion( extensions, arguments.coreVersion );
				} else {
					extensions = filterCollapsedByCoreVersion( extensions, arguments.coreVersion );
				}
			}

			if ( !arguments.withLogo ) {
				_stripExtensionLogos( extensions );
			} else {
				_logoThumbnails().shrinkAll( extensions );
			}

			if ( !arguments.all ) {
				_fillOlderFromMavenVersions( extensions, arguments.type, arguments.coreVersion );
			}

			variables._simpleCache[ cacheKey ] = extensions;
		}
		return variables._simpleCache[ cacheKey ];
	}

	/**
	 * The details of an extension. Without a version (or "latest") that is the newest version of the given type
	 * (see list()) that fits the core version, "release" being the newest final. A version that is given
	 * explicitly is returned as it is, whatever its type.
	 */
	public function getExtensionDetail(
		  required string  id
		,          string  version      = "latest"
		,          boolean flush        = false
		,          boolean withLogo     = false
		,          string  coreVersion  = ""
		,          string  type         = "all"
	) {
		if ( !IsQuery( variables.extensionMeta ?: "" ) || arguments.flush ) {
			loadMeta();
		} else {
			refreshIfStale();
		}
		var mapped = getExtensionVersions();

		// org.lucee:<artifact>[:version] is the Maven coordinates, not the lex id
		_applyOrgLuceeGav( arguments, mapped );

		if ( StructKeyExists( mapped, arguments.id ) ) {
			if ( arguments.version == "latest" || isEmpty( arguments.version ) ) {
				arguments.version = _getLatestVersion( mapped[ arguments.id ], arguments.coreVersion, arguments.type );
			}
			var direct = {};
			if ( !StructKeyExists( mapped[ arguments.id ], arguments.version ) && getMavenOnly() ) {
				direct = _ensureRemoteVersion( arguments.id, arguments.version );
				mapped = getExtensionVersions();
			}
			if ( StructKeyExists( mapped[ arguments.id ], arguments.version ) || !StructIsEmpty( direct ) ) {
				var ext = StructKeyExists( mapped[ arguments.id ], arguments.version )
					? StructCopy( mapped[ arguments.id ][ arguments.version ] )
					: direct;

				// LDEV-6795: a version that is asked for explicitly is not served to a core that can't load it. Without a
				// core version there is nothing to check against, so it is served as it is.
				if ( Len( arguments.coreVersion ) && !_fitsCoreVersion( ext.minCoreVersion, arguments.coreVersion ) ) {
					return {};
				}
				if ( !arguments.withLogo ) {
					ext.image = "";
				}
				_logFlatFallback( ext.filename, "details" );
				return ext;
			}
		}

		return {};
	}

	/**
	 * When the requested id is org.lucee:<artifact> or org.lucee:<artifact>:<version>, replace it
	 * with the known lex id. "mail" is tried as "mail-extension" when that is how the artifact is published.
	 * Other groups are left alone. The min-core check in getExtensionDetail (LDEV-6795) still applies.
	 */
	private void function _applyOrgLuceeGav( required struct args, required struct mapped ) {
		if ( StructKeyExists( arguments.mapped, arguments.args.id ) ) {
			return;
		}
		var gav = _parseOrgLuceeGav( arguments.args.id );
		if ( StructIsEmpty( gav ) ) {
			return;
		}
		var id = _idForOrgLuceeArtifact( gav.artifact );
		if ( !Len( id ) ) {
			return;
		}
		arguments.args.id = id;
		if ( Len( gav.version ) && ( !Len( arguments.args.version ?: "" ) || arguments.args.version == "latest" ) ) {
			arguments.args.version = gav.version;
		}
	}

	private struct function _parseOrgLuceeGav( required string id ) {
		var parts = ListToArray( arguments.id, ":", true );
		if ( ArrayLen( parts ) < 2 || ArrayLen( parts ) > 3 ) {
			return {};
		}
		if ( CompareNoCase( parts[ 1 ], "org.lucee" ) != 0 ) {
			return {};
		}
		var artifact = parts[ 2 ];
		var version  = ArrayLen( parts ) == 3 ? parts[ 3 ] : "";
		if ( !Len( artifact ) || !ReFind( "^[A-Za-z0-9._-]+$", artifact ) ) {
			return {};
		}
		if ( Len( version ) && !ReFind( "^[A-Za-z0-9._+-]+$", version ) ) {
			return {};
		}
		return { artifact=artifact, version=version };
	}

	private string function _idForOrgLuceeArtifact( required string artifact ) {
		var names = [ arguments.artifact ];
		if ( !ReFindNoCase( "-extension$", arguments.artifact ) ) {
			ArrayAppend( names, arguments.artifact & "-extension" );
		}
		for ( var name in names ) {
			var group = _groupForArtifact( name );
			if ( Len( group ) && CompareNoCase( group, "org.lucee" ) != 0 ) {
				continue;
			}
			var id = _artifactIdExactOrIgnoreCase( name );
			if ( Len( id ) ) {
				return id;
			}
		}
		return "";
	}

	private string function _artifactIdExactOrIgnoreCase( required string artifact ) {
		var id = variables._mavenState.artifactIds[ arguments.artifact ] ?: "";
		if ( Len( id ) ) {
			return id;
		}
		for ( var art in variables._mavenState.artifactIds ?: {} ) {
			if ( CompareNoCase( art, arguments.artifact ) == 0 ) {
				return variables._mavenState.artifactIds[ art ] ?: "";
			}
		}
		return "";
	}

	/**
	 * The url to download an extension file from. Maven first (LDEV-6795): a file that is in the Maven folder of our
	 * bucket (LDEV-6789) is served from the Maven cdn url, a file that is available from a Maven repository from
	 * there, this goes for a flat file too when the Maven layout has the same extension and version. Everything
	 * else is the fallback to the flat bucket, served from the given default (flat extensions cdn) url.
	 */
	public string function getDownloadUrl( required string fileName, required string defaultBaseUrl ) {
		var mavenPath = getMavenOnly() ? "" : ( variables._mavenPaths[ arguments.fileName ] ?: "" );

		if ( Len( mavenPath ) && Len( getMavenCdnUrl() ) ) {
			return _withTrailingSlash( getMavenCdnUrl() ) & mavenPath;
		}

		var remote = variables._mavenRemote[ arguments.fileName ] ?: "";

		if ( IsStruct( remote ) ) {
			// Central first, then lucee-services. getFileUrl HEADs the file and only returns a URL that exists.
			var resolved = getMavenSource().getFileUrl( remote.artifact, remote.version, remote.repos );

			if ( Len( resolved ) ) {
				return resolved;
			}

			SystemOutput( "Could not resolve the download url of [#arguments.fileName#] in the maven repositories.", true );
		}

		// Maven only: there is no flat bucket to fall back to, nothing to download from
		if ( getMavenOnly() ) {
			return "";
		}

		_logFlatFallback( arguments.fileName, "download" );

		return arguments.defaultBaseUrl & arguments.fileName;
	}

	public function getExtensionFileMatchingBundle( required string bundleName, required string bundleVersion ) {
		var exts = _mapExtensionQueryByFilename( getExtensionMeta() );

		if ( arguments.bundleVersion == "latest" ) {
			for ( var prefix in _bundleLexNamePrefixes( arguments.bundleName ) ) {
				for ( var lexFile in exts ) {
					if ( lexFile.startsWith( prefix & "-" ) || lexFile.startsWith( prefix & "." ) ) {
						return lexFile;
					}
				}
			}
			return "";
		}

		for ( var name in extensionFileNamesForBundle( arguments.bundleName, arguments.bundleVersion ) ) {
			if ( StructKeyExists( exts, name ) ) {
				return name;
			}
		}

		return "";
	}

	/**
	 * Filenames to try when an OSGi bundle name should match an extension .lex.
	 * org.lucee.chart.extension / 2.0.0.1 also tries chart-extension-2.0.0.1.lex.
	 */
	public array function extensionFileNamesForBundle( required string bundleName, required string bundleVersion ) {
		var names = [];
		var seen  = {};
		var versions = [
			  arguments.bundleVersion
			, Replace( arguments.bundleVersion, ".", "-", "all" )
			, Replace( arguments.bundleVersion, "-", ".", "all" )
		];

		for ( var prefix in _bundleLexNamePrefixes( arguments.bundleName ) ) {
			for ( var version in versions ) {
				for ( var sep in [ "-", "." ] ) {
					var name = prefix & sep & version & ".lex";
					if ( !StructKeyExists( seen, name ) ) {
						seen[ name ] = true;
						ArrayAppend( names, name );
					}
				}
			}
		}

		return names;
	}

	private array function _bundleLexNamePrefixes( required string bundleName ) {
		var prefixes = [
			  arguments.bundleName
			, Replace( arguments.bundleName, ".", "-", "all" )
			, Replace( arguments.bundleName, "-", ".", "all" )
		];

		// org.lucee.chart.extension -> chart-extension (the Maven artifact / lex filename)
		if ( Left( arguments.bundleName, 10 ) == "org.lucee." ) {
			var shortName = Mid( arguments.bundleName, 11 );
			ArrayAppend( prefixes, shortName );
			ArrayAppend( prefixes, Replace( shortName, ".", "-", "all" ) );
			ArrayAppend( prefixes, Replace( shortName, "-", ".", "all" ) );
		}

		// a bundle that ships inside an extension of another name (lexBundles.json)
		for ( var art in _lexBundleArtifacts( arguments.bundleName ) ) {
			ArrayAppend( prefixes, art );
		}

		var out  = [];
		var seen = {};
		for ( var prefix in prefixes ) {
			if ( Len( prefix ) && !StructKeyExists( seen, prefix ) ) {
				seen[ prefix ] = true;
				ArrayAppend( out, prefix );
			}
		}

		return out;
	}

	// artifacts listed for this bundle in lexBundles.json (same file as MavenMatcher)
	private array function _lexBundleArtifacts( required string bundleName ) {
		if ( !StructKeyExists( variables, "_lexBundles" ) ) {
			var path = GetDirectoryFromPath( GetCurrentTemplatePath() ) & "legacy/lexBundles.json";
			variables._lexBundles = FileExists( path ) ? DeserializeJSON( FileRead( path ) ) : {};
		}
		return variables._lexBundles[ arguments.bundleName ] ?: [];
	}

// PRIVATE HELPERS
	private function _listLexFilesFromBucket() {
		// Maven only: there is no flat bucket
		if ( getMavenOnly() ) {
			return QueryNew( "name,size,type,dateLastModified,attributes,mode,directory" );
		}

		return DirectoryList(
			  path     = getS3Root()
			, sort     = "name"
			, listInfo = "query"
			, filter   = "*.lex"
		);
	}

	/**
	 * LDEV-6789: lists the extension files in the Maven layout, one folder per artifact
	 * <mavenRoot>/<artifactId>-extension/<version>/<artifactId>-extension-<version>.lex
	 * The -lite.lex variants are not extensions in their own right and are ignored.
	 * "complete" is false when part of the layout could not be listed.
	 */
	private struct function _listMavenLexFiles() {
		var result = { files=[], complete=true };
		var root   = getMavenRoot();

		if ( !Len( root ) ) {
			return result;
		}
		root = _withTrailingSlash( root );

		try {
			var artifacts = DirectoryList( path=root, listInfo="query", sort="name", type="dir" );
		} catch( any e ) {
			SystemOutput( "Error listing the maven layout [#root#]: #e.message#", true );
			result.complete = false;
			return result;
		}

		for ( var artifact in artifacts ) {
			if ( !artifact.name.endsWith( "-extension" ) ) {
				continue;
			}

			try {
				var lexFiles = DirectoryList( path=root & artifact.name, recurse=true, listInfo="query", sort="name", filter="*.lex" );
			} catch( any e ) {
				SystemOutput( "Error listing the maven layout for [#artifact.name#]: #e.message#", true );
				result.complete = false;
				continue;
			}

			for ( var lex in lexFiles ) {
				var version = ListLast( lex.directory, "/\" );

				if ( lex.type == "file" && lex.name == artifact.name & "-" & version & ".lex" ) {
					ArrayAppend( result.files, {
						  name     = lex.name
						, path     = artifact.name & "/" & version & "/" & lex.name
						, artifact = artifact.name
						, version  = version
					} );
				}
			}
		}

		return result;
	}

	private function _namesFromListing( lexFiles ) {
		var names = {};

		for ( var i=1; i<=QueryRecordCount( arguments.lexFiles ); i++ ) {
			names[ arguments.lexFiles.name[ i ] ] = true;
		}

		return names;
	}

	/**
	 * LDEV-6789: the extension files of the Maven repositories, the same structs as _listMavenLexFiles() returns
	 * (with repos instead of a path). "complete" is false when part of the repositories could not be listed.
	 */
	private struct function _listRemoteMavenFiles() {
		var result = { files=[], complete=true };

		if ( !IsObject( getMavenSource() ?: "" ) || !getMavenSource().hasRepos() ) {
			return result;
		}

		try {
			// Maven only: at startup only the latest (and release, if different) of each artifact, so a cold start does not download every historical .lex. list(all=true) and a specific version still fetch the rest on demand.
			var latestOnly = getMavenOnly() && !variables._wantAllRemoteVersions;
			result = getMavenSource().listExtensions( latestOnly=latestOnly );
			variables._lastListedAll = !latestOnly;
			if ( !StructIsEmpty( result.versions ?: {} ) ) {
				variables._mavenVersions = result.versions;
				// kept with the maven state (see _saveMavenState), so a cold start that can't list the repositories
				// still knows the versions
				variables._mavenStateChanged = true;
			}
		} catch ( any e ) {
			SystemOutput( "Error listing the maven repositories: #e.message#", true );
			result = { files=[], complete=false };
		}

		if ( StructIsEmpty( variables._mavenVersions ) ) {
			_loadMavenState( false );
			variables._mavenVersions = variables._mavenState.versions ?: {};
		}

		if ( ArrayLen( variables._pendingRemoteFiles ) ) {
			for ( var file in variables._pendingRemoteFiles ) {
				ArrayAppend( result.files, file );
			}
			variables._pendingRemoteFiles = [];
		}

		return result;
	}

	private void function _ensureAllRemoteVersions() {
		if ( variables._allRemoteVersionsLoaded && IsQuery( variables.extensionMeta ?: "" ) ) {
			return;
		}
		variables._wantAllRemoteVersions = true;
		loadMeta();
		if ( !variables._lastListedAll ) {
			// that was a load that was running already (latest only), this one lists every version
			loadMeta();
		}
		variables._allRemoteVersionsLoaded = true;
	}

	/**
	 * A version that is asked for explicitly but not in the meta (Maven only lists the newest ones at startup):
	 * only that version is looked up (see MavenExtensionSource.findVersion) and, when it is not known yet, its file
	 * is read and added to the meta. The rest of the meta is left as it is, nothing else is listed or downloaded.
	 *
	 * The lookup and the download only lock this one file, never the whole meta, so a slow or missing version
	 * does not hold up requests for other extensions, and a running meta load does not hold up this one. A version
	 * no repository has is remembered for a while (_remoteMissTtlMs) and answered as not found right away.
	 *
	 * Returns the details of the version when they could not be added to the meta yet (a meta load is running and
	 * adds them), an empty struct otherwise (added, or not available).
	 */
	private struct function _ensureRemoteVersion( required string id, required string version ) {
		if ( !Len( arguments.version ) || arguments.version == "latest" ) {
			return {};
		}
		var missKey = arguments.id & "|" & arguments.version;
		if ( Val( variables._remoteMisses[ missKey ] ?: 0 ) > GetTickCount() ) {
			return {};
		}
		var artifact = _artifactForId( arguments.id );
		if ( !Len( artifact ) || !IsObject( getMavenSource() ?: "" ) ) {
			return {};
		}

		var name   = artifact & "-" & arguments.version & ".lex";
		var result = {};

		lock name="#variables._lockId#-remote-#name#" type="exclusive" timeout=60 throwOnTimeout=false {
			// another request may have got it while this one waited for the lock
			var known = getExtensionVersions() ?: {};
			if ( StructKeyExists( known, arguments.id ) && StructKeyExists( known[ arguments.id ], arguments.version ) ) {
				return {};
			}
			var pending = variables._pendingRemote[ name ] ?: "";
			if ( IsStruct( pending ) ) {
				return pending.detail;
			}

			var found = getMavenSource().findVersion( artifact, arguments.version );
			if ( !( found.found ?: false ) ) {
				_rememberRemoteMiss( missKey );
				return {};
			}
			// a HEAD (its result is cached) before the download, so a version that is listed but has no file
			// is not waited for with the download timeout
			if ( !Len( getMavenSource().getFileUrl( artifact, arguments.version, found.repos ) ) ) {
				_rememberRemoteMiss( missKey );
				return {};
			}

			var current = IsQuery( variables.extensionMeta ?: "" ) ? variables.extensionMeta : _getEmptyExtensionsQuery();
			var fetched = _fetchLexFile(
				  { name=name, artifact=artifact, version=arguments.version, source="repo", repos=found.repos }
				, ListToArray( current.columnList )
			);

			if ( StructKeyExists( fetched, "error" ) ) {
				SystemOutput( "Error processing lex file: [#name#]: #fetched.error#", true );
				// could be a passing network problem: only remembered briefly
				_rememberRemoteMiss( missKey, 60000 );
				return {};
			}
			if ( fetched.extMeta.id != arguments.id || fetched.extMeta.version != arguments.version ) {
				SystemOutput( "Extension file [#name#] is [#fetched.extMeta.id#] [#fetched.extMeta.version#], not [#arguments.id#] [#arguments.version#], ignoring it.", true );
				_deleteTmpFile( fetched.tmpFile );
				_rememberRemoteMiss( missKey );
				return {};
			}

			var location = { artifact=artifact, version=arguments.version, repos=found.repos };
			variables._mavenRemote[ name ] = location;

			// only a short wait: a meta load holds this lock while it runs, it then adds the file itself
			var added = false;
			lock type="exclusive" name="readExtMeta" timeout=1 throwOnTimeout=false {
				_addRemoteFile( name, fetched, location );
				added = true;
			}

			if ( !added ) {
				var detail = Duplicate( fetched.extMeta );
				detail.filename        = name;
				detail.versionSortable = Len( detail.version ) ? VersionUtils::sortableVersionString( detail.version ) : "";
				detail.trial           = false;
				detail.releaseType     = Len( detail.releaseType ?: "" ) ? detail.releaseType : "all";
				variables._pendingRemote[ name ] = { fetched=fetched, location=location, detail=detail };
				result = detail;
			}
		}

		return result;
	}

	// adds a file fetched on demand to the meta, the caller holds the readExtMeta lock
	private void function _addRemoteFile( required string name, required struct fetched, required struct location ) {
		var meta = IsQuery( variables.extensionMeta ?: "" ) ? variables.extensionMeta : _getEmptyExtensionsQuery();

		if ( _hasFile( meta, arguments.name, arguments.fetched.extMeta.id, arguments.fetched.extMeta.version ) ) {
			_deleteTmpFile( arguments.fetched.tmpFile );
		} else {
			_storeLexFile( meta, arguments.name, arguments.fetched );
			QuerySort( meta, "id,versionSortable", "asc,desc" );
			_writeMetaFileToS3( meta );
		}

		variables._mavenRemote[ arguments.name ] = arguments.location;
		setExtensionMeta( meta );
		_buildServed();
		setExtensionVersions( _createExtensionAndVersionMap() );
		reset();
	}

	// the files fetched on demand while a meta load was running, added to the meta that load builds
	private boolean function _addPendingRemote( required query meta ) {
		var changed = false;

		for ( var name in StructKeyArray( variables._pendingRemote ) ) {
			var pending = variables._pendingRemote[ name ] ?: "";
			if ( !IsStruct( pending ) ) {
				continue;
			}
			if ( _hasFile( arguments.meta, name, pending.fetched.extMeta.id, pending.fetched.extMeta.version ) ) {
				_deleteTmpFile( pending.fetched.tmpFile );
			} else {
				_storeLexFile( arguments.meta, name, pending.fetched );
				changed = true;
			}
			variables._mavenRemote[ name ] = pending.location;
			StructDelete( variables._pendingRemote, name );
		}

		return changed;
	}

	private boolean function _hasFile( required query meta, required string name, required string id, required string version ) {
		for ( var i=1; i<=QueryRecordCount( arguments.meta ); i++ ) {
			if ( arguments.meta.filename[ i ] == arguments.name || ( arguments.meta.id[ i ] == arguments.id && arguments.meta.version[ i ] == arguments.version ) ) {
				return true;
			}
		}

		return false;
	}

	private void function _rememberRemoteMiss( required string key, numeric ttlMs=variables._remoteMissTtlMs ) {
		// bounded: the versions asked for come from the requests
		if ( StructCount( variables._remoteMisses ) >= variables._remoteMissMax ) {
			variables._remoteMisses = {};
		}
		variables._remoteMisses[ arguments.key ] = GetTickCount() + arguments.ttlMs;
	}

	private string function _artifactForId( required string id ) {
		for ( var artifact in variables._mavenState.artifactIds ) {
			if ( ( variables._mavenState.artifactIds[ artifact ] ?: "" ) == arguments.id ) {
				return artifact;
			}
		}
		if ( IsQuery( variables.extensionMeta ?: "" ) ) {
			for ( var row in variables.extensionMeta ) {
				if ( ( row.id ?: "" ) == arguments.id && Len( row.filename ?: "" ) ) {
					// filename is <artifact>-<version>.lex; artifact ends in -extension
					var base = ReReplaceNoCase( row.filename, "\.lex$", "" );
					var cut  = FindNoCase( "-extension-", base );
					if ( cut ) {
						return Left( base, cut + Len( "extension" ) );
					}
				}
			}
		}
		return "";
	}

	/**
	 * All the files of the maven sources by file name. A file that is in the Maven folder of our bucket and in
	 * a Maven repository is taken from our bucket.
	 */
	private struct function _mavenCandidates( required array bucketFiles, required array remoteFiles ) {
		var candidates = [:];

		for ( var file in arguments.bucketFiles ) {
			candidates[ file.name ] = _withCandidateGroup( {
				  name     = file.name
				, artifact = file.artifact
				, version  = file.version
				, source   = "bucket"
				, path     = file.path
			}, file.group ?: "" );
		}

		for ( var file in arguments.remoteFiles ) {
			if ( !StructKeyExists( candidates, file.name ) ) {
				candidates[ file.name ] = _withCandidateGroup( {
					  name     = file.name
					, artifact = file.artifact
					, version  = file.version
					, source   = "repo"
					, repos    = file.repos
				}, file.group ?: "" );
			}
		}

		return candidates;
	}

	/**
	 * The candidates plus every version of the last Maven listing (variables._mavenVersions) that is not one of them,
	 * as a "repo" candidate. Only used to know where a file can be had from, nothing is downloaded for them.
	 */
	private struct function _withListedVersions( required struct candidates ) {
		var all = StructCopy( arguments.candidates );

		for ( var artifact in variables._mavenVersions ) {
			var versions = variables._mavenVersions[ artifact ];

			for ( var version in versions ) {
				var name = artifact & "-" & version & ".lex";

				if ( !StructKeyExists( all, name ) ) {
					all[ name ] = _withCandidateGroup( {
						  name     = name
						, artifact = artifact
						, version  = version
						, source   = "repo"
						, repos    = versions[ version ]
					} );
				}
			}
		}

		return all;
	}

	/**
	 * Remembers where the files of the extension meta can be had from a Maven source (LDEV-6795: Maven first). That is
	 * a file of the meta with the name of a Maven file, and a file with another name (the flat bucket has the older
	 * ones under their old names) of an id and version the Maven sources have.
	 */
	private function _setMavenLocations( candidates, bucketComplete, remoteComplete, meta ) {
		// when part of a source could not be listed, keep what we know already
		var paths  = arguments.bucketComplete ? {} : variables._mavenPaths;
		var remote = arguments.remoteComplete ? {} : variables._mavenRemote;
		var byKey  = {};

		// the id of an artifact is learned when its first file is read, see _addMavenCandidates
		for ( var name in arguments.candidates ) {
			var candidate = arguments.candidates[ name ];
			var id        = variables._mavenState.artifactIds[ candidate.artifact ] ?: "";

			if ( Len( id ) && !StructKeyExists( byKey, id & "|" & candidate.version ) ) {
				byKey[ id & "|" & candidate.version ] = candidate;
			}
		}

		for ( var i=1; i<=QueryRecordCount( arguments.meta ); i++ ) {
			var fileName = arguments.meta.filename[ i ];
			var key      = arguments.meta.id[ i ] & "|" & arguments.meta.version[ i ];
			var found    = arguments.candidates[ fileName ] ?: ( byKey[ key ] ?: "" );

			if ( !IsStruct( found ) ) {
				continue;
			}

			if ( found.source == "bucket" ) {
				paths[ fileName ] = found.path;
			} else {
				var location = { artifact=found.artifact, version=found.version, repos=found.repos };
				if ( Len( found.group ?: "" ) ) {
					location.group = found.group;
				}
				remote[ fileName ] = location;
			}
		}

		variables._mavenPaths  = paths;
		variables._mavenRemote = remote;
	}

	/**
	 * Adds the files from the maven sources the extension meta doesn't have yet. The Maven sources also hold
	 * older versions (copied over from the flat bucket, partly under a different file name), so a file is
	 * only added when its id and version are not known yet. Files found to be known are remembered (also
	 * after a restart) and not looked at again.
	 *
	 * To not download all the files that are known already, the id of an extension is learned from the newest
	 * file of each artifact first, the older versions of that id are then skipped when known without a download.
	 * The files are downloaded and read in parallel, in batches.
	 */
	private function _addMavenCandidates( meta, candidates, flatNames, timeoutSecs, rebuild ) {
		var changed       = false;
		var knownFiles    = {};
		var knownVersions = {};
		var pending       = [];

		_loadMavenState( arguments.rebuild );

		for ( var i=1; i<=QueryRecordCount( arguments.meta ); i++ ) {
			knownFiles   [ arguments.meta.filename[ i ] ] = true;
			knownVersions[ arguments.meta.id[ i ] & "|" & arguments.meta.version[ i ] ] = true;
		}

		for ( var name in arguments.candidates ) {
			if (    !StructKeyExists( knownFiles, name )
				 && !StructKeyExists( arguments.flatNames, name )
				 && !StructKeyExists( variables._mavenState.skipped, name )
			) {
				ArrayAppend( pending, arguments.candidates[ name ] );
			}
		}

		pending = _skipKnownVersions( pending, knownVersions );

		if ( ArrayLen( pending ) ) {
			setting requesttimeout=Max( arguments.timeoutSecs, ArrayLen( pending ) * 4 );

			// the newest version first, the first of every artifact we don't know the id of yet goes first
			ArraySort( pending, function( a, b ) {
				return Compare( VersionUtils::sortableVersionString( b.version ), VersionUtils::sortableVersionString( a.version ) );
			} );

			var first = [];
			var rest  = [];
			var seen  = {};

			for ( var candidate in pending ) {
				if ( StructKeyExists( variables._mavenState.artifactIds, candidate.artifact ) || StructKeyExists( seen, candidate.artifact ) ) {
					ArrayAppend( rest, candidate );
				} else {
					seen[ candidate.artifact ] = true;
					ArrayAppend( first, candidate );
				}
			}

			changed = _fetchAndAdd( arguments.meta, first, knownVersions );
			rest    = _skipKnownVersions( rest, knownVersions );
			changed = _fetchAndAdd( arguments.meta, rest, knownVersions ) || changed;
		}

		_saveMavenState();

		return changed;
	}

	// drops the files of which the id of the artifact is known and the version is known too
	private array function _skipKnownVersions( required array candidates, required struct knownVersions ) {
		var remaining = [];

		for ( var candidate in arguments.candidates ) {
			var id = variables._mavenState.artifactIds[ candidate.artifact ] ?: "";

			if ( Len( id ) && StructKeyExists( arguments.knownVersions, id & "|" & candidate.version ) ) {
				_skipMavenFile( candidate.name );
			} else {
				ArrayAppend( remaining, candidate );
			}
		}

		return remaining;
	}

	private function _skipMavenFile( required string fileName ) {
		SystemOutput( "Extension file [#arguments.fileName#] has the same id and version as a known extension, ignoring it.", true );
		variables._mavenState.skipped[ arguments.fileName ] = true;
		variables._mavenStateChanged = true;
	}

	// downloads and reads the files in batches, adds them one by one (the extension meta isn't thread safe)
	private function _fetchAndAdd( required query meta, required array candidates, required struct knownVersions ) {
		var changed = false;
		var cols    = ListToArray( arguments.meta.columnList );
		var count   = ArrayLen( arguments.candidates );

		for ( var start=1; start<=count; start+=variables._fetchBatchSize ) {
			var batch   = ArraySlice( arguments.candidates, start, Min( variables._fetchBatchSize, count - start + 1 ) );
			var fetched = StructNew( "sync" );

			ArrayEach( batch, function( candidate, index ) {
				fetched[ arguments.index ] = _fetchLexFile( arguments.candidate, cols );
			}, true, getFetchThreads() );

			for ( var i=1; i<=ArrayLen( batch ); i++ ) {
				var candidate = batch[ i ];
				var result    = fetched[ i ];

				if ( StructKeyExists( result, "error" ) ) {
					// will be tried again with the next refresh
					SystemOutput( "Error processing lex file: [#candidate.name#]: #result.error#", true );
					continue;
				}

				var key = result.extMeta.id & "|" & result.extMeta.version;

				if ( Len( result.extMeta.id ) && ( variables._mavenState.artifactIds[ candidate.artifact ] ?: "" ) != result.extMeta.id ) {
					variables._mavenState.artifactIds[ candidate.artifact ] = result.extMeta.id;
					variables._mavenStateChanged = true;
				}

				if ( StructKeyExists( arguments.knownVersions, key ) ) {
					_skipMavenFile( candidate.name );
					_deleteTmpFile( result.tmpFile );
					continue;
				}

				arguments.knownVersions[ key ] = true;
				_storeLexFile( arguments.meta, candidate.name, result );
				changed = true;
			}
		}

		return changed;
	}

	private function _loadMavenState( required boolean rebuild ) {
		if ( arguments.rebuild ) {
			// the extension meta is built from scratch, so is what we know about the files
			variables._mavenState = { skipped={}, artifactIds={}, versions={} };
			variables._mavenStateChanged = true;
			variables._mavenStateLoaded  = true;
		} else if ( !variables._mavenStateLoaded ) {
			var raw = services.CacheDir::readText( getS3Root() & "/extensions-maven.json", true );

			if ( Len( raw ) ) {
				try {
					var state = DeserializeJson( raw, false );
					variables._mavenState = { skipped=state.skipped ?: {}, artifactIds=state.artifactIds ?: {}, versions=state.versions ?: {} };
				} catch ( any e ) {
					// unreadable state is a cache miss, it is rebuilt and saved again
					SystemOutput( "Extension Maven state could not be parsed, rebuilding it: #e.message#", true );
				}
			}
			variables._mavenStateLoaded = true;
		}
	}

	private function _saveMavenState() {
		if ( variables._mavenStateChanged ) {
			if ( !StructIsEmpty( variables._mavenVersions ) ) {
				variables._mavenState.versions = variables._mavenVersions;
			}
			try {
				services.CacheDir::writeAtomic( getS3Root() & "/extensions-maven.json", SerializeJson( variables._mavenState ), true );
				variables._mavenStateChanged = false;
			} catch ( any e ) {
				// only a cache: kept in memory and written again with the next change
				SystemOutput( "Extension Maven state could not be saved: #e.message#", true );
			}
		}
	}

	private function _withTrailingSlash( path ) {
		return Right( arguments.path, 1 ) == "/" ? arguments.path : arguments.path & "/";
	}

	// this happens once at startup / init
	private function _readExistingMetaFileFromS3() {
		// a missing or unreadable file is a cache miss: the meta is rebuilt from the sources and written again
		var raw = services.CacheDir::readText( getS3Root() & "/extensions.json", true );
		if ( Len( raw ) ) {
			try {
				return _updateExtensionSorting( DeserializeJson( raw, false ) );
			} catch ( any e ) {
				SystemOutput( "Extension meta could not be parsed, rebuilding it: #e.message#", true );
			}
		}
		return _getEmptyExtensionsQuery();
	}

	/* 
		LDEV-5699, LDEV-6089
		Reprocesses all versionSortable values on startup to apply current business rules.
		This ensures legacy data with incorrect sorting is fixed automatically.
	*/ 
	private function _updateExtensionSorting( meta ){
		for ( var i = 1; i <= meta.recordCount; i++ ) {
			if ( len( meta.version[ i ] ) ) {
				meta.versionSortable[ i ] = VersionUtils::sortableVersionString( meta.version[ i ] );
			}
		}
		QuerySort( meta, "id,versionSortable", "asc,desc" );
		return meta;
	}

	private function _writeMetaFileToS3( meta ) {
		var metaFile = getS3Root() & "/extensions.json";

		// atomic: the instances share the folder (Cloud Run: /download/provider/extensions/)
		try {
			services.CacheDir::writeAtomic( metaFile, SerializeJson( meta ), true );
		} catch ( any e ) {
			// only a cache: the meta in memory is served, a storage error must not fail the load
			SystemOutput( "Extension meta could not be saved: #e.message#", true );
		}
	}

	private function _getEmptyExtensionsQuery() {
		return QueryNew( "id,version,versionSortable,name,description,filename,image,category,author,created,releaseType,"
			& "minLoaderVersion,minCoreVersion,price,currency,disableFull,trial,older,olderName,"
			& "olderDate,promotionLevel,promotionText,projectUrl,sourceUrl,documentionUrl,packaging" );
	}

	// LDEV-6795: is there a Maven source to serve from? Without one everything is served from the flat bucket.
	private boolean function _hasMavenSource() {
		var source = getMavenSource() ?: "";

		return Len( getMavenRoot() ) > 0 || ( IsObject( source ) && source.hasRepos() );
	}

	// LDEV-6795: is the file served from a Maven source (Maven first), the others are the fallback to the flat bucket
	private boolean function _isMavenServed( required string fileName ) {
		return ( StructKeyExists( variables._mavenPaths, arguments.fileName ) && Len( getMavenCdnUrl() ) > 0 )
			|| StructKeyExists( variables._mavenRemote, arguments.fileName );
	}

	/**
	 * LDEV-6795: the extension meta as it is served, which is not all there is in the meta:
	 * - without the flat fallback only what is served from a Maven source (not when there is no Maven source
	 *   at all, that would leave nothing to serve)
	 * - the min core version of the packaging for Maven applied, so every list, latest and download answer is
	 *   based on the version an extension can be loaded with
	 */
	private function _buildServed() {
		var served   = Duplicate( getExtensionMeta() );
		var dropFlat = !getFlatFallback();

		// Maven only: never the flat files, there are none
		if ( getMavenOnly() ) {
			dropFlat = true;
		} else if ( dropFlat && !_hasMavenSource() ) {
			SystemOutput( "The flat S3 fallback is switched off, but there is no Maven source configured. Ignoring that, the flat files are served.", true );
			dropFlat = false;
		}

		for ( var i=QueryRecordCount( served ); i>=1; i-- ) {
			if ( dropFlat && !_isMavenServed( served.filename[ i ] ) ) {
				QueryDeleteRow( served, i );
			} else {
				served.minCoreVersion[ i ] = _effectiveMinCore( served.minCoreVersion[ i ], served.packaging[ i ] );
			}
		}

		variables._served = served;
	}

	private query function _getServed() {
		if ( !IsQuery( variables._served ) ) {
			_buildServed();
		}

		return variables._served;
	}

	private function _settingsChanged() {
		if ( IsQuery( variables.extensionMeta ?: "" ) ) {
			_buildServed();
			setExtensionVersions( _createExtensionAndVersionMap() );
			reset();
		}
	}

	/**
	 * LDEV-6795: the minimum core version to load an extension, the one of its manifest, or the minimum core version
	 * for Maven packaged extensions (mavenOnlyMinCore) when that is higher and the extension is packaged for Maven.
	 */
	private string function _effectiveMinCore( required string minCore, required string packaging ) {
		var cutoff = getMavenOnlyMinCore();

		if ( !Len( cutoff ) || arguments.packaging != "maven" ) {
			return arguments.minCore;
		}
		if ( !Len( arguments.minCore ) ) {
			return cutoff;
		}

		return Compare( VersionUtils::sortableVersionString( cutoff ), VersionUtils::sortableVersionString( arguments.minCore ) ) > 0
			? cutoff : arguments.minCore;
	}

	// can a core version (of 4 parts) load an extension with the given minimum core version? When in doubt: yes
	private boolean function _fitsCoreVersion( required string minCore, required string coreVersion ) {
		var v = ListToArray( arguments.coreVersion, "." );

		if ( !Len( arguments.minCore ) || ArrayLen( v ) < 4 ) {
			return true;
		}

		return services.versionUtils::checkVersionGTE( arguments.minCore, v[ 1 ], v[ 2 ], v[ 3 ], v[ 4 ] );
	}

	// LDEV-6795: a file that is not served from a Maven source, although there is one, is served by the fallback to the flat bucket
	private function _logFlatFallback( required string fileName, required string what ) {
		if ( !_hasMavenSource() || _isMavenServed( arguments.fileName ) ) {
			return;
		}

		if ( arguments.what == "download" ) {
			variables._flatHits[ arguments.fileName ] = ( variables._flatHits[ arguments.fileName ] ?: 0 ) + 1;
		}

		SystemOutput( "Flat S3 fallback: the #arguments.what# of [#arguments.fileName#] is served from the flat bucket, it is not in the Maven layout.", true );
	}

	private function _logFallbackSummary( required query meta ) {
		if ( getMavenOnly() ) {
			SystemOutput( "Extensions: [#QueryRecordCount( arguments.meta )#] files, served from the Maven repositories only (STORAGE=maven).", true );
			return;
		}

		if ( !_hasMavenSource() ) {
			return;
		}

		var flatOnly = 0;

		for ( var i=1; i<=QueryRecordCount( arguments.meta ); i++ ) {
			if ( !_isMavenServed( arguments.meta.filename[ i ] ) ) {
				flatOnly++;
			}
		}

		SystemOutput( "Extensions: [#flatOnly#] of [#QueryRecordCount( arguments.meta )#] files are only in the flat S3 bucket, the flat S3 fallback is [#getFlatFallback() ? 'on' : 'off'#]"
			& ( getFlatFallback() ? "." : ", they are not served." ), true );
	}

	private function _mapExtensionQueryByFilename( extensionQuery ) {
		var mapped = [:];

		for( var e in arguments.extensionQuery ) {
			mapped[ e.filename ] = e;
		}

		return mapped;
	}

	/**
	 * adds a file of the flat bucket, returns "added" or "failed"
	 */
	private function _addLexFile( fileName, extensionMetaQuery ) {
		SystemOutput( "Loading new extension file [#arguments.fileName#] from S3.", true );

		var fetched = _fetchLexFile(
			  { name=arguments.fileName, source="flat" }
			, ListToArray( arguments.extensionMetaQuery.columnList )
		);

		if ( StructKeyExists( fetched, "error" ) ) {
			// for now, just to get through them all!
			SystemOutput( "Error processing lex file: [#arguments.fileName#]: #fetched.error#", true );
			return "failed";
		}

		_storeLexFile( arguments.extensionMetaQuery, arguments.fileName, fetched );

		return "added";
	}

	/**
	 * Gets a file (from the flat bucket, the Maven folder of our bucket or a Maven repository) and reads its
	 * manifest and logo. Returns { tmpFile, extMeta } or, when that fails, { error }. Can run in parallel.
	 */
	private struct function _fetchLexFile( required struct candidate, required array cols ) {
		var tmpFile = GetTempFile( GetTempDirectory(), "lexfile", ListLast( arguments.candidate.name, "." ) );

		try {
			_downloadCandidate( arguments.candidate, tmpFile );

			var extMeta  = _initExtensionMetaFromManifest( tmpFile, arguments.cols );
			var manifest = _readLexManifest( tmpFile );
			// prefer a public artifact logo URL (or a manifest image that is already a .png URL) over
			// reading META-INF/logo.png and embedding it as base64, so the listing stays small.
			extMeta.image = _resolveLogoImage( arguments.candidate, manifest, extMeta.image ?: "", tmpFile );

			return { tmpFile=tmpFile, extMeta=extMeta };
		} catch ( any e ) {
			_deleteTmpFile( tmpFile );

			return { error=e.message };
		}
	}

	// gets a file of the flat bucket, the Maven folder of our bucket or a Maven repository to the given (temp) file
	private function _downloadCandidate( required struct candidate, required string target ) {
		switch ( arguments.candidate.source ) {
			case "bucket":
				FileCopy( _withTrailingSlash( getMavenRoot() ) & arguments.candidate.path, arguments.target );
			break;
			case "repo":
				getMavenSource().download( arguments.candidate.artifact, arguments.candidate.version, arguments.candidate.repos, arguments.target );
			break;
			default:
				if ( getMavenOnly() ) {
					throw( type="ExtensionMetadataReader", message="[#arguments.candidate.name#] is not in a Maven repository, there is no flat bucket (STORAGE=maven)" );
				}
				FileCopy( getS3Root() & "/" & arguments.candidate.name, arguments.target );
		}
	}

	// adds a file got by _fetchLexFile() to the extension meta and registers its bundles
	private function _storeLexFile( required query meta, required string fileName, required struct fetched ) {
		var extMeta = arguments.fetched.extMeta;

		extMeta.filename        = arguments.fileName;
		extMeta.versionSortable = Len( extMeta.version ) ? VersionUtils::sortableVersionString( extMeta.version ) : "";
		extMeta.trial           = false; // "TODO"???
		extMeta.releaseType     = Len( extMeta.releaseType ) ? extMeta.releaseType : "all";

		QueryAddRow( arguments.meta, extMeta );

		// Maven only: registerBundleFromExtensionJar() is a no-op without a
		// bundle bucket, but listing jars via zip:// still extracts the whole
		// lex (including large bundled jars) into temp/compress.
		if ( !getMavenOnly() ) {
			try {
				_processExtensionJars( arguments.fetched.tmpFile );
			} catch ( any e ) {
				SystemOutput( "Error registering the bundles of lex file: [#arguments.fileName#]: #e.message#", true );
			}
		}

		_deleteTmpFile( arguments.fetched.tmpFile );
	}

	private function _deleteTmpFile( tmpFile ) {
		try {
			FileDelete( arguments.tmpFile );
		} catch( any e ) {
			SystemOutput( e, true );
		}
	}

	private function _readLexManifest( filePath ) {
		try {
			var mf = ManifestRead( arguments.filePath );
		} catch( any e ) {}

		return mf.main ?: {};
	}

	private function _initExtensionMetaFromManifest( lexFile, cols ) {
		var mf             = _readLexManifest( arguments.lexFile );
		var meta           = {};
		var commonMappings = {
			  created          = "Built-Date"
			, minCoreVersion   = "lucee-core-version"
			, minLoaderVersion = "lucee-loader-version"
			, releaseType      = "release-type"
		};

		for( var col in arguments.cols ) {
			meta[ col ] = mf[ col ] ?: "";
		}

		for( var mapping in commonMappings ) {
			if ( !Len( meta[ mapping ] ?: "" ) && Len( mf[ commonMappings[ mapping ] ] ?: "" ) ) {
				meta[ mapping ] = mf[ commonMappings[ mapping ] ]
			}
		}

		if ( StructKeyExists( meta, "packaging" ) ) {
			meta.packaging = _probePackaging( arguments.lexFile, mf );
		}

		return meta;
	}

	/**
	 * LDEV-6795: how an extension file is packaged, "osgi" (the jars of the extension in a jars folder, which any
	 * Lucee can load), "maven" (the jars are Maven artifacts, no jars folder, which only newer Lucee versions can
	 * load) or "unknown". Unknown is treated like osgi, we don't hold back an extension when we are not sure.
	 */
	private string function _probePackaging( required string lexFile, struct manifest={} ) {
		try {
			// Read the entry names with ZipFile so the archive is not extracted
			// to temp/compress (zip:// does that for the whole lex, including jars).
			var names     = _zipEntryNames( arguments.lexFile );
			var hasJars   = false;
			var hasMaven  = false;
			var hasCoords = Len( arguments.manifest.groupId ?: "" ) && Len( arguments.manifest.artifactId ?: "" );

			for ( var name in names ) {
				var entry = Replace( name, "\\", "/", "all" );

				if ( ReFindNoCase( "^jars/[^/]+\.jar$", entry ) ) {
					hasJars = true;
				}
				if ( Left( entry, 6 ) == "maven/" || entry == "maven/" || Left( entry, 4 ) == "mvn/" || entry == "mvn/" ) {
					hasMaven = true;
				}
			}

			if ( hasJars ) {
				return "osgi";
			}
			if ( hasMaven || hasCoords ) {
				return "maven";
			}
		} catch ( any e ) {
			SystemOutput( "Could not probe the packaging of [#arguments.lexFile#]: #e.message#", true );
		}

		return "unknown";
	}

	/**
	 * LDEV-6795: the packaging is only needed for the minimum core version of Maven packaged extensions, so
	 * the files in the meta that were added before it was recorded are only read for it when that minimum is set.
	 * Limited to packagingBackfillMax files per load, the rest is done by the next ones. Returns whether the meta changed.
	 */
	private boolean function _backfillPackaging( required query meta ) {
		if ( !Len( getMavenOnlyMinCore() ) ) {
			return false;
		}

		var pending = [];

		for ( var i=1; i<=QueryRecordCount( arguments.meta ) && ArrayLen( pending ) < getPackagingBackfillMax(); i++ ) {
			if ( !Len( arguments.meta.packaging[ i ] ) ) {
				ArrayAppend( pending, i );
			}
		}

		if ( !ArrayLen( pending ) ) {
			return false;
		}

		SystemOutput( "Reading the packaging of [#ArrayLen( pending )#] extension files.", true );
		setting requesttimeout=Max( 600, ArrayLen( pending ) * 4 );

		var found   = StructNew( "sync" );
		var changed = false;

		ArrayEach( pending, function( row ) {
			var candidate = _locateFile( meta.filename[ row ] );
			var tmpFile   = GetTempFile( GetTempDirectory(), "lexfile", "lex" );

			try {
				_downloadCandidate( candidate, tmpFile );
				found[ row ] = _probePackaging( tmpFile, _readLexManifest( tmpFile ) );
			} catch ( any e ) {
				// stays empty, is tried again with the next load
				SystemOutput( "Error probing the packaging of [#meta.filename[ row ]#]: #e.message#", true );
			}

			_deleteTmpFile( tmpFile );
		}, true, getFetchThreads() );

		for ( var row in found ) {
			arguments.meta.packaging[ Val( row ) ] = found[ row ];
			changed = true;
		}

		return changed;
	}

	// where the file of the given name is served from, in the form of the candidates of _mavenCandidates()
	private struct function _locateFile( required string fileName ) {
		if ( StructKeyExists( variables._mavenPaths, arguments.fileName ) ) {
			return { name=arguments.fileName, source="bucket", path=variables._mavenPaths[ arguments.fileName ] };
		}
		if ( StructKeyExists( variables._mavenRemote, arguments.fileName ) ) {
			var remote = Duplicate( variables._mavenRemote[ arguments.fileName ] );

			remote.name   = arguments.fileName;
			remote.source = "repo";

			return remote;
		}

		return { name=arguments.fileName, source="flat" };
	}

	// the extension meta of a state file written before the packaging was recorded has no such column
	private function _ensureColumns( required query meta ) {
		if ( !ListFindNoCase( arguments.meta.columnList, "packaging" ) ) {
			var values = [];

			for ( var i=1; i<=arguments.meta.recordCount; i++ ) {
				ArrayAppend( values, "" );
			}

			QueryAddColumn( arguments.meta, "packaging", "varchar", values );
		}
	}


	/**
	 * The image value for a newly read lex file: a public artifact logo URL when that file is there,
	 * otherwise a manifest image that is already a .png URL, otherwise the embedded logo as base64.
	 */
	private string function _resolveLogoImage( required struct candidate, required struct manifest, required string currentImage, required string lexFile ) {
		var current = Trim( arguments.currentImage );

		// a custom .png URL already in the manifest is kept as it is, except a GitHub raw URL, which
		// is rate-limited and is replaced by the public artifact logo when that file is there.
		if ( _isPngLogoUrl( current ) && !_isGithubRawLogoUrl( current ) ) {
			return current;
		}

		var hosted = _hostedArtifactLogoUrl( _logoCoords( arguments.candidate, arguments.manifest ) );
		if ( Len( hosted ) ) {
			return hosted;
		}
		if ( _isPngLogoUrl( current ) ) {
			return current;
		}

		return _getLogoThumbnail( arguments.lexFile );
	}

	/**
	 * Replaces a stored base64 logo with the public artifact logo URL when that file is there.
	 * Returns whether any row changed. Listing requests only read the result, they do not check URLs.
	 */
	private boolean function _preferArtifactLogoUrls( required query meta ) {
		if ( !ListFindNoCase( arguments.meta.columnList, "image" ) ) {
			return false;
		}

		var changed = false;

		for ( var i=1; i<=QueryRecordCount( arguments.meta ); i++ ) {
			var current = Trim( arguments.meta.image[ i ] );
			if ( _isPngLogoUrl( current ) && !_isGithubRawLogoUrl( current ) ) {
				continue;
			}

			var hosted = _hostedArtifactLogoUrl( _logoCoordsFromRow( arguments.meta, i ) );
			if ( Len( hosted ) && hosted != current ) {
				arguments.meta.image[ i ] = hosted;
				changed = true;
			}
		}

		return changed;
	}

	private struct function _withCandidateGroup( required struct candidate, string group="" ) {
		var groupId = Trim( arguments.group );

		if ( !Len( groupId ) ) {
			groupId = _groupForArtifact( arguments.candidate.artifact ?: "" );
		}
		if ( Len( groupId ) ) {
			arguments.candidate.group = groupId;
		}

		return arguments.candidate;
	}

	private string function _groupForArtifact( required string artifact ) {
		if ( !Len( Trim( arguments.artifact ) ) ) {
			return "";
		}

		try {
			if ( IsObject( getMavenSource() ?: "" ) ) {
				return Trim( getMavenSource().getGroup( arguments.artifact ) );
			}
		} catch ( any e ) {}

		return "";
	}

	/**
	 * groupId and artifactId from a Maven candidate (preferred) or the lex manifest.
	 */
	private struct function _logoCoords( struct candidate={}, struct manifest={} ) {
		var group    = Trim( arguments.candidate.group ?: "" );
		var artifact = Trim( arguments.candidate.artifact ?: "" );

		if ( !Len( group ) ) {
			group = Trim( arguments.manifest.groupId ?: "" );
		}
		if ( !Len( artifact ) ) {
			artifact = Trim( arguments.manifest.artifactId ?: "" );
		}
		if ( !Len( group ) ) {
			group = _groupForArtifact( artifact );
		}
		if ( !Len( group ) || !Len( artifact ) ) {
			return {};
		}

		return { group=group, artifact=artifact };
	}

	/**
	 * groupId and artifactId of an already stored meta row, from the Maven locations learned
	 * in this load (not from the row itself: those columns are not part of the listing query).
	 */
	private struct function _logoCoordsFromRow( required query meta, required numeric row ) {
		var fileName = arguments.meta.filename[ arguments.row ];
		var version  = arguments.meta.version[ arguments.row ];
		var id       = arguments.meta.id[ arguments.row ];
		var remote   = variables._mavenRemote[ fileName ] ?: "";
		var path     = variables._mavenPaths[ fileName ] ?: "";
		var artifact = "";
		var group    = "";

		if ( IsStruct( remote ) ) {
			artifact = Trim( remote.artifact ?: "" );
			group    = Trim( remote.group ?: "" );
		}
		if ( !Len( artifact ) && Len( path ) ) {
			artifact = Trim( ListFirst( Replace( path, "\", "/", "all" ), "/" ) );
		}
		if ( !Len( artifact ) ) {
			for ( var name in variables._mavenState.artifactIds ?: {} ) {
				if ( ( variables._mavenState.artifactIds[ name ] ?: "" ) == id ) {
					artifact = name;
					break;
				}
			}
		}
		if ( !Len( artifact ) && Len( version ) && Right( fileName, Len( version ) + 5 ) == "-" & version & ".lex" ) {
			var fromFile = Left( fileName, Len( fileName ) - Len( version ) - 5 );
			if ( Len( fromFile ) && (
				   StructKeyExists( variables._mavenState.artifactIds ?: {}, fromFile )
				|| StructKeyExists( variables._mavenVersions, fromFile )
			) ) {
				artifact = fromFile;
			}
		}
		if ( !Len( group ) ) {
			group = _groupForArtifact( artifact );
		}
		if ( !Len( group ) || !Len( artifact ) ) {
			return {};
		}

		return { group=group, artifact=artifact };
	}

	/**
	 * The public artifact logo URL when the file is known to be there, otherwise an empty string.
	 * Same pattern as Lucee 8: {artifactLogoBaseUrl}{group}-{artifact}.png (dots become dashes).
	 * Default base: https://artifacts.lucee.org/
	 * No version is appended; a logo change under the same name keeps the same URL.
	 */
	private string function _hostedArtifactLogoUrl( required struct coords ) {
		if ( !Len( arguments.coords.group ?: "" ) || !Len( arguments.coords.artifact ?: "" ) ) {
			return "";
		}

		var address = _artifactLogoUrl( arguments.coords.group, arguments.coords.artifact );
		if ( !Len( address ) || !_artifactLogoExists( address ) ) {
			return "";
		}

		return address;
	}

	private string function _artifactLogoUrl( required string groupId, required string artifactId ) {
		var group    = Trim( arguments.groupId );
		var artifact = Trim( arguments.artifactId );
		var base     = Trim( getArtifactLogoBaseUrl() ?: "" );

		if ( !Len( group ) || !Len( artifact ) || !Len( base ) ) {
			return "";
		}
		if ( Right( base, 1 ) != "/" ) {
			base &= "/";
		}

		return base & Replace( group & "-" & artifact, ".", "-", "all" ) & ".png";
	}

	/**
	 * Whether the public artifact logo is there. Only called while the meta is built.
	 * A test probe (a struct of url > boolean, or an object with exists(url)) is used when set,
	 * so the tests never make an HTTP request. Definitive answers are remembered; a transient
	 * failure is not cached and is treated as missing for this build.
	 */
	private boolean function _artifactLogoExists( required string logoUrl ) {
		var address = Trim( arguments.logoUrl );
		if ( !Len( address ) ) {
			return false;
		}

		var probe = getArtifactLogoProbe() ?: "";
		// a probe with exists(url) (a component or a struct of functions) is used first, so tests
		// can count the calls; a plain struct of url > boolean is the simple case
		if ( !IsSimpleValue( probe ) && StructKeyExists( probe, "exists" ) ) {
			try {
				return probe.exists( address ) ? true : false;
			} catch ( any e ) {
				return false;
			}
		}
		if ( IsStruct( probe ) ) {
			return IsBoolean( probe[ address ] ?: false ) && probe[ address ];
		}

		var cached = variables._artifactLogoCache[ address ] ?: "";
		if ( IsStruct( cached ) && DateDiff( "s", cached.time, Now() ) < ( cached.exists ? variables._artifactLogoExistsTtl : variables._artifactLogoMissingTtl ) ) {
			return cached.exists;
		}

		var status = 0;
		try {
			http url=address method="head" timeout=variables._artifactLogoHeadTimeout redirect=true
				useragent="lucee-data-provider extension provider" result="local.res" {};
			status = Val( local.res.statusCode ?: 0 );
		} catch ( any e ) {
			status = 0;
		}

		if ( status >= 200 && status < 400 ) {
			variables._artifactLogoCache[ address ] = { exists=true, time=Now() };
			return true;
		}
		if ( status == 404 || status == 410 ) {
			variables._artifactLogoCache[ address ] = { exists=false, time=Now() };
			return false;
		}

		return false;
	}

	private boolean function _isGithubRawLogoUrl( required string src ) {
		return FindNoCase( "raw.githubusercontent.com/", arguments.src ) > 0;
	}

	/**
	 * True when the value is an http(s) URL whose path ends in .png (case-insensitive). A query string
	 * is ignored, so https://example.com/logo.PNG?v=1 counts. The Lucee Administrator takes the file
	 * type from the URL's extension, so other endings are left to the embedded-logo path.
	 */
	private boolean function _isPngLogoUrl( required string src ) {
		var value = Trim( arguments.src );
		if ( !ReFindNoCase( "^https?://", value ) ) {
			return false;
		}

		var path = ListFirst( ListFirst( value, "?" ), "##" );

		return ReFindNoCase( "\.png$", path ) > 0;
	}

	private function _getLogoThumbnail( lexFile ){
		var logoBytes  = _zipEntryBytes( arguments.lexFile, "META-INF/logo.png" );
		var logoBase64 = "";

		if ( !IsNull( logoBytes ) && Len( logoBytes ) ) {
			// reduce colour depth to 8 bit by writing to gif
			var tmpPng      = GetTempFile( GetTempDirectory(), "logo", ".png" );
			var tmpGifThumb = GetTempFile( GetTempDirectory(), "logo", ".gif" );

			try {
				FileWrite( tmpPng, logoBytes );
				ImageWrite( ImageRead( tmpPng ), tmpGifThumb );
				logoBase64 = ToBase64( FileReadBinary( tmpGifThumb ) );
			} finally {
				_deleteTmpFile( tmpPng );
				_deleteTmpFile( tmpGifThumb );
			}
		}

		return logoBase64;
	}

	private function _createExtensionAndVersionMap() {
		var raw = _getServed();
		var mapped = {};
		for( var extAndVersion in raw ) {
			mapped[ extAndVersion.id ] = mapped[ extAndVersion.id ] ?: [ _latest=extAndVersion.version ];
			mapped[ extAndVersion.id ][ extAndVersion.version ] = extAndVersion;
		}

		return mapped;
	}

	/**
	 * Entry names of a lex/zip, without extracting the archive to disk.
	 */
	private array function _zipEntryNames( required string lexFile ) {
		var names = [];
		var zip   = CreateObject( "java", "java.util.zip.ZipFile" ).init( arguments.lexFile );

		try {
			var entries = zip.entries();

			while ( entries.hasMoreElements() ) {
				ArrayAppend( names, entries.nextElement().getName() );
			}
		} finally {
			zip.close();
		}

		return names;
	}

	/**
	 * The bytes of one zip entry, or null when the entry is not there.
	 * Does not extract the rest of the archive.
	 */
	private any function _zipEntryBytes( required string lexFile, required string entryName ) {
		var zip = CreateObject( "java", "java.util.zip.ZipFile" ).init( arguments.lexFile );

		try {
			var wanted = Replace( arguments.entryName, "\\", "/", "all" );
			var entry  = zip.getEntry( wanted );

			if ( IsNull( entry ) ) {
				var entries = zip.entries();

				while ( entries.hasMoreElements() ) {
					var candidate = entries.nextElement();
					if ( Replace( candidate.getName(), "\\", "/", "all" ) == wanted ) {
						entry = candidate;
						break;
					}
				}
			}

			if ( IsNull( entry ) ) {
				return;
			}

			var instream = zip.getInputStream( entry );

			try {
				return instream.readAllBytes();
			} finally {
				instream.close();
			}
		} finally {
			zip.close();
		}
	}

	/**
	 * Lucee's zip:// resource extracts archives under {temp}/compress and
	 * leaves them there. Remove leftovers from this process.
	 */
	private void function _cleanupCompressTemp() {
		var dir = GetTempDirectory();
		if ( Right( dir, 1 ) != "/" && Right( dir, 1 ) != "\\" ) {
			dir &= "/";
		}
		dir &= "compress";

		if ( DirectoryExists( dir ) ) {
			try {
				DirectoryDelete( dir, true );
			} catch ( any e ) {
				SystemOutput( "Could not clean Lucee's zip extract folder [#dir#]: #e.message#", true );
			}
		}
	}

	private function _processExtensionJars( lexFile ){
		var lexFileJarsDir = "zip://" & arguments.lexFile & "!jars/";

		if ( DirectoryExists( lexFileJarsDir )) {
			for( var jar in DirectoryList( path=lexFileJarsDir, listInfo="query", filter="*.jar" ) ) {
				if ( jar.type == "file" && jar.size > 0 ) {
					getBundleDownloadService().registerBundleFromExtensionJar( jar.directory, jar.name );
				}
			}
		}
	}

	/**
	 * Adds versions known from Maven Central and lucee-services metadata to `older`, without downloading
	 * every historical .lex at listing time. A version asked for later is still fetched on demand.
	 *
	 * With a core version, only versions that core can load are added, as /full/{id} answers a 404 for the others:
	 * a version that is in the meta is added when its minimum core version fits, a version that is not in the meta
	 * (its minimum core version is not known) only when it is older than the version the extension is listed with,
	 * that is the newest one of the meta that fits the core. Older Administrators (Lucee 5.4) offer every version of
	 * `older`, newest first, so a newer version that only fits newer cores was offered to them and failed.
	 */
	private function _fillOlderFromMavenVersions( required query extensions, required string type, string coreVersion="" ) {
		if ( StructIsEmpty( variables._mavenVersions ?: {} ) ) {
			return;
		}
		var mapped = Len( arguments.coreVersion ) ? ( getExtensionVersions() ?: {} ) : {};

		for ( var i=1; i<=QueryRecordCount( arguments.extensions ); i++ ) {
			var artifact = _artifactForId( arguments.extensions.id[ i ] );
			if ( !Len( artifact ) || !StructKeyExists( variables._mavenVersions, artifact ) ) {
				continue;
			}

			var current = arguments.extensions.version[ i ];
			var known   = {};
			var older   = IsArray( arguments.extensions.older[ i ] ) ? Duplicate( arguments.extensions.older[ i ] ) : [];
			var names   = IsArray( arguments.extensions.olderName[ i ] ) ? Duplicate( arguments.extensions.olderName[ i ] ) : [];
			var dates   = IsArray( arguments.extensions.olderDate[ i ] ) ? Duplicate( arguments.extensions.olderDate[ i ] ) : [];

			for ( var version in older ) {
				known[ version ] = true;
			}

			var extra = [];
			for ( var version in StructKeyArray( variables._mavenVersions[ artifact ] ) ) {
				if ( version == current || StructKeyExists( known, version ) ) {
					continue;
				}
				if ( !_matchesReleaseType( version, arguments.type ) ) {
					continue;
				}
				if ( Len( arguments.coreVersion ) ) {
					var knownVersions = mapped[ arguments.extensions.id[ i ] ] ?: {};
					if ( StructKeyExists( knownVersions, version ) && version != "_latest" ) {
						if ( !_fitsCoreVersion( knownVersions[ version ].minCoreVersion, arguments.coreVersion ) ) {
							continue;
						}
					} else if ( Compare( services.VersionUtils::sortableVersionString( version ), services.VersionUtils::sortableVersionString( current ) ) > 0 ) {
						continue;
					}
				}
				ArrayAppend( extra, version );
			}

			if ( !ArrayLen( extra ) ) {
				continue;
			}

			ArraySort( extra, function( a, b ) {
				return Compare( services.VersionUtils::sortableVersionString( b ), services.VersionUtils::sortableVersionString( a ) );
			} );

			var cores = ( ListFindNoCase( QueryColumnList( arguments.extensions ), "coreVersion" ) && IsArray( arguments.extensions.coreVersion[ i ] ) )
				? Duplicate( arguments.extensions.coreVersion[ i ] ) : [];

			for ( var version in extra ) {
				ArrayAppend( older, version );
				ArrayAppend( names, artifact & "-" & version & ".lex" );
				ArrayAppend( dates, "" );
				ArrayAppend( cores, "" );
			}

			arguments.extensions.older    [ i ] = older;
			arguments.extensions.olderName[ i ] = names;
			arguments.extensions.olderDate[ i ] = dates;
			if ( ListFindNoCase( QueryColumnList( arguments.extensions ), "coreVersion" ) ) {
				arguments.extensions.coreVersion[ i ] = cores;
			}
		}
	}

	private function _filterByReleaseType( extensions, type ) {
		for( var i=arguments.extensions.recordcount; i>=1; i-- ) {
			if ( !_matchesReleaseType( arguments.extensions.version[ i ], arguments.type ) ) {
				QueryDeleteRow( arguments.extensions, i );
			}
		}
	}

	/**
	 * Is a version of the given release type? "snapshot": only snapshots, "abc": only alphas, betas and release
	 * candidates, "release": finals only (none of the above), any other type, including "all": every version.
	 */
	private boolean function _matchesReleaseType( required string version, required string type ) {
		switch( arguments.type ) {
			case "snapshot":
				return FindNoCase( '-SNAPSHOT', arguments.version ) > 0;
			case "abc":
				return FindNoCase( '-ALPHA', arguments.version ) > 0
					|| FindNoCase( '-BETA' , arguments.version ) > 0
					|| FindNoCase( '-RC'   , arguments.version ) > 0;
			case "release":
				return FindNoCase( '-ALPHA'   , arguments.version ) == 0
					&& FindNoCase( '-BETA'    , arguments.version ) == 0
					&& FindNoCase( '-RC'      , arguments.version ) == 0
					&& FindNoCase( '-SNAPSHOT', arguments.version ) == 0;
		}

		return true;
	}

	private function _logoThumbnails() {
		// not variables._logoThumbnails: that is this function, assigning it replaced the function after the first call
		if ( !IsObject( variables._logoThumbnailer ?: "" ) ) {
			variables._logoThumbnailer = new services.LogoThumbnails( getListingLogoMaxSize() );
		}

		return variables._logoThumbnailer;
	}

	private function _stripExtensionLogos( extensions, type ) {
		for ( var i=QueryRecordCount( arguments.extensions ); i >= 1; i-- ) {
			arguments.extensions.image[ i ] = "";
		}
	}

	private function _stripAllButLatestVersions( extensions ) {
		var last      = "";
		var colList   = QueryColumnList( arguments.extensions );
		var stripped  = QueryNew( colList & ",coreVersion" ); // add extra column for backwards compat
		var older     = [];
		var olderName = [];
		var olderDate = [];
		var coreVersion = [];

		for( var ext in arguments.extensions ) {
			if ( last != ext.id ) {
				var strippedCount = QueryRecordcount( stripped );
				if( strippedCount > 0 ) {
					stripped.older    [ strippedCount ] = older;
					stripped.olderName[ strippedCount ] = olderName;
					stripped.olderDate[ strippedCount ] = olderDate;
					stripped.coreVersion[ strippedCount ] = coreVersion;

					older     = [];
					olderName = [];
					olderDate = [];
					coreVersion = [];
				}

				QueryAddrow( stripped, ext );
			} else if ( Len( ext.version ) ) {
				ArrayAppend( older    ,     ext.version  );
				ArrayAppend( olderName,     ext.filename );
				ArrayAppend( olderDate,     ext.created  );
				ArrayAppend( coreVersion,   ext.minCoreVersion  );
			}

			last=ext.id;
		}

		var strippedCount = QueryRecordcount( stripped );
		if ( strippedCount ) {
			stripped.older    [ strippedCount ] = older;
			stripped.olderName[ strippedCount ] = olderName;
			stripped.olderDate[ strippedCount ] = olderDate;
			stripped.coreVersion[ strippedCount ] = coreVersion;
		}

		return stripped;
	}

	private function _removeRedundantExtensions( cachedExts, knownNames ) {
		var changed = false;

		for( var i=QueryRecordCount( arguments.cachedExts ); i>0; i-- ){
			if ( !StructKeyExists( arguments.knownNames, arguments.cachedExts.filename[ i ] ) ) {
				changed = true;
				SystemOutput( "Deleting [#arguments.cachedExts.filename[ i ]#] extension from cached query as it no longer exists in our lex file lookup.", true );
				QueryDeleteRow( arguments.cachedExts, i );
			}
		}

		return changed;
	}

	/**
	 * For a collapsed listing (latest + older[]), keep the row when any
	 * version fits the running core. If the latest does not fit, promote
	 * the newest older version that does. Used by list() when all=false.
	 */
	public query function filterCollapsedByCoreVersion( required query extensions, required string coreVersion ) {
		for ( var i=QueryRecordCount( arguments.extensions ); i>=1; i-- ) {
			var chosen = _versionsFittingCore( arguments.extensions, i, arguments.coreVersion );
			if ( !ArrayLen( chosen ) ) {
				QueryDeleteRow( arguments.extensions, i );
				continue;
			}

			var current = chosen[ 1 ];
			if ( current.version != arguments.extensions.version[ i ] ) {
				arguments.extensions.version        [ i ] = current.version;
				arguments.extensions.filename       [ i ] = current.filename;
				arguments.extensions.minCoreVersion [ i ] = current.minCore;
				if ( ListFindNoCase( QueryColumnList( arguments.extensions ), "created" ) ) {
					arguments.extensions.created[ i ] = current.created;
				}
				if ( ListFindNoCase( QueryColumnList( arguments.extensions ), "versionSortable" ) ) {
					arguments.extensions.versionSortable[ i ] = services.VersionUtils::sortableVersionString( current.version );
				}
			}

			var older     = [];
			var olderName = [];
			var olderDate = [];
			var cores     = [];
			for ( var j=2; j<=ArrayLen( chosen ); j++ ) {
				ArrayAppend( older,     chosen[ j ].version );
				ArrayAppend( olderName, chosen[ j ].filename );
				ArrayAppend( olderDate, chosen[ j ].created );
				ArrayAppend( cores,     chosen[ j ].minCore );
			}
			arguments.extensions.older    [ i ] = older;
			arguments.extensions.olderName[ i ] = olderName;
			arguments.extensions.olderDate[ i ] = olderDate;
			if ( ListFindNoCase( QueryColumnList( arguments.extensions ), "coreVersion" ) ) {
				arguments.extensions.coreVersion[ i ] = cores;
			}
		}

		return arguments.extensions;
	}

	private array function _versionsFittingCore( required query extensions, required numeric row, required string coreVersion ) {
		var fits = [];
		var i    = arguments.row;
		if ( _fitsCoreVersion( arguments.extensions.minCoreVersion[ i ], arguments.coreVersion ) ) {
			ArrayAppend( fits, {
				  version  = arguments.extensions.version[ i ]
				, filename = arguments.extensions.filename[ i ]
				, minCore  = arguments.extensions.minCoreVersion[ i ]
				, created  = ListFindNoCase( QueryColumnList( arguments.extensions ), "created" ) ? arguments.extensions.created[ i ] : ""
			} );
		}

		var older   = IsArray( arguments.extensions.older[ i ] ) ? arguments.extensions.older[ i ] : [];
		var names   = IsArray( arguments.extensions.olderName[ i ] ) ? arguments.extensions.olderName[ i ] : [];
		var dates   = IsArray( arguments.extensions.olderDate[ i ] ) ? arguments.extensions.olderDate[ i ] : [];
		var cores   = ( ListFindNoCase( QueryColumnList( arguments.extensions ), "coreVersion" ) && IsArray( arguments.extensions.coreVersion[ i ] ) )
			? arguments.extensions.coreVersion[ i ] : [];

		for ( var j=1; j<=ArrayLen( older ); j++ ) {
			var minCore = ArrayLen( cores ) >= j ? cores[ j ] : "";
			if ( _fitsCoreVersion( minCore, arguments.coreVersion ) ) {
				ArrayAppend( fits, {
					  version  = older[ j ]
					, filename = ArrayLen( names ) >= j ? names[ j ] : ""
					, minCore  = minCore
					, created  = ArrayLen( dates ) >= j ? dates[ j ] : ""
				} );
			}
		}

		return fits;
	}

	private function _filterByCoreVersion( required query extensions, required string coreVersion ) {
		var v = listToArray( arguments.coreVersion, "." );
		var filtered = queryFilter( arguments.extensions, function( row ){
			if ( len( row.minCoreVersion ) == 0 ) return true;
			var _v = v; // avoids scope cascading 4x
			return valid =services.versionUtils::checkVersionGTE( row.minCoreVersion, _v[ 1 ], _v[ 2 ], _v[ 3 ], _v[ 4 ] );
		});
		return filtered;
	}

	/**
	 * The newest version of the extension of the given release type that fits the core version, the versions are
	 * in the order of the extension meta, newest first. An empty string when there is no version of that type.
	 */
	private function _getLatestVersion( extVersions, coreVersion, type="all" ) {
		if ( len( arguments.coreVersion ) == 0 && arguments.type == "all" ) return arguments.extVersions._latest;

		var cv          = listToArray( arguments.coreVersion, "." );
		var typeMatched = false;

		loop collection="#arguments.extVersions#" key="local.k" value="local.v" {
			if (k == "_latest") continue;
			if ( !_matchesReleaseType( k, arguments.type ) ) continue;
			typeMatched = true;
			if ( len( arguments.coreVersion ) == 0 ) return k;
			if ( services.versionUtils::checkVersionGTE( v.minCoreVersion, cv[ 1 ], cv[ 2 ], cv[ 3 ], cv[ 4 ] ) )
				return k;
		}

		if ( typeMatched ) {
			throw "No extension version available for [#arguments.coreVersion#]";
		}

		return "";
	}
}
