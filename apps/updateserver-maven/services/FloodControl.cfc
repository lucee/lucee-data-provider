/**
 * In-memory flood control for the update/extension provider.
 *
 * Counts requests per client IP and path (the query string is not part of
 * the key). When one key goes over FLOOD_MAX_REQUESTS in FLOOD_WINDOW_SECONDS,
 * further requests for that key are answered with 429 and Retry-After for
 * FLOOD_BLOCK_SECONDS (default one hour). Other paths from the same IP are not affected.
 *
 * The counts live in a bounded ConcurrentHashMap on this instance only and
 * are dropped when the instance stops. The common path is lock-free.
 *
 * /healthcheck/, /ready/ and /warmup/ are not counted. Query strings and
 * Lucee security-key params are never logged.
 */
component {

	public static string function PREFIX() {
		return "FLOOD_CONTROL";
	}

	public function init(
		  any enabled       = ""
		, any maxRequests   = ""
		, any windowSeconds = ""
		, any blockSeconds  = ""
		, any maxEntries    = ""
	) {
		var env = server.system.environment;

		variables.enabled        = _bool( _first( arguments.enabled,       env.FLOOD_CONTROL_ENABLED ?: "" ), true );
		variables.maxRequests    = _positive( _first( arguments.maxRequests,   env.FLOOD_MAX_REQUESTS   ?: "" ), 10 );
		variables.windowSeconds  = _positive( _first( arguments.windowSeconds, env.FLOOD_WINDOW_SECONDS ?: "" ), 60 );
		variables.blockSeconds   = _positive( _first( arguments.blockSeconds,  env.FLOOD_BLOCK_SECONDS  ?: "" ), 3600 );
		variables.maxEntries     = _positive( _first( arguments.maxEntries,    env.FLOOD_MAX_ENTRIES    ?: "" ), 20000 );
		variables.windowMs       = variables.windowSeconds * 1000;
		variables.blockMs        = variables.blockSeconds * 1000;
		variables.cleanupEveryMs = 60000;
		variables.entries        = CreateObject( "java", "java.util.concurrent.ConcurrentHashMap" ).init();
		variables.lastCleanup    = CreateObject( "java", "java.util.concurrent.atomic.AtomicLong" ).init( JavaCast( "long", 0 ) );
		variables.blockLogCount  = CreateObject( "java", "java.util.concurrent.atomic.AtomicInteger" ).init( JavaCast( "int", 0 ) );
		variables.lastLogLine    = "";

		return this;
	}

	/**
	 * Record one request and decide whether it may proceed.
	 * Returns { allowed, retryAfter } (retryAfter is seconds, 0 when allowed).
	 * When ip or path are omitted they are taken from this request (cgi).
	 */
	public struct function check( string ip="", string path="" ) {
		if ( !variables.enabled ) {
			return _allow();
		}

		var srcIp = Len( arguments.ip ) ? arguments.ip : clientIp();
		var reqPath = _pathKey( Len( arguments.path ) ? arguments.path : requestPath() );

		if ( isSkippedPath( reqPath ) ) {
			return _allow();
		}

		var now   = _now();
		var key   = _key( srcIp, reqPath );
		var entry = _entryFor( key, now );
		if ( IsNull( entry ) || !IsStruct( entry ) ) {
			// the map is at its cap: fail open rather than block a new key
			return _allow();
		}

		var blockedUntil = entry.blockedUntil.get();
		if ( blockedUntil > now ) {
			return _deny( _retryAfterSeconds( blockedUntil, now ) );
		}

		// a block that has just ended starts a fresh window (and may be logged again later)
		if ( blockedUntil > 0 && blockedUntil <= now ) {
			if ( entry.blockedUntil.compareAndSet( JavaCast( "long", blockedUntil ), JavaCast( "long", 0 ) ) ) {
				entry.windowStart.set( JavaCast( "long", now ) );
				entry.count.set( JavaCast( "int", 1 ) );
				return _allow();
			}
		}

		var windowStart = entry.windowStart.get();
		if ( ( now - windowStart ) >= variables.windowMs ) {
			if ( entry.windowStart.compareAndSet( JavaCast( "long", windowStart ), JavaCast( "long", now ) ) ) {
				entry.count.set( JavaCast( "int", 1 ) );
				entry.blockedUntil.set( JavaCast( "long", 0 ) );
				return _allow();
			}
		}

		var n = entry.count.incrementAndGet();
		if ( n > variables.maxRequests ) {
			var until = now + variables.blockMs;
			var prev  = entry.blockedUntil.get();
			if ( prev <= now ) {
				if ( entry.blockedUntil.compareAndSet( JavaCast( "long", prev ), JavaCast( "long", until ) ) ) {
					_logBlock( srcIp, reqPath, n, _retryAfterSeconds( until, now ) );
				} else {
					until = entry.blockedUntil.get();
				}
			} else {
				until = prev;
			}

			return _deny( _retryAfterSeconds( until, now ) );
		}

		return _allow();
	}

	/**
	 * Client IP: first hop of X-Forwarded-For, otherwise REMOTE_ADDR.
	 */
	public string function clientIp( string forwardedFor, string remoteAddr ) {
		if ( !StructKeyExists( arguments, "forwardedFor" ) ) {
			arguments.forwardedFor = cgi.http_x_forwarded_for ?: "";
		}
		if ( !StructKeyExists( arguments, "remoteAddr" ) ) {
			arguments.remoteAddr = cgi.remote_addr ?: "";
		}

		var forwarded = Trim( arguments.forwardedFor );
		if ( Len( forwarded ) ) {
			return Trim( ListFirst( forwarded ) );
		}

		return Trim( arguments.remoteAddr );
	}

	/**
	 * Request path without the query string (security-key params live there).
	 */
	public string function requestPath( string scriptName, string pathInfo ) {
		if ( !StructKeyExists( arguments, "scriptName" ) ) {
			arguments.scriptName = cgi.script_name ?: "";
		}
		if ( !StructKeyExists( arguments, "pathInfo" ) ) {
			arguments.pathInfo = cgi.path_info ?: "";
		}

		var script = Trim( arguments.scriptName );
		var info   = Trim( arguments.pathInfo );
		var path   = script;

		if ( Len( info ) && !FindNoCase( info, script ) ) {
			path &= info;
		}

		return _pathKey( path );
	}

	/**
	 * Probes and warmup are never counted, so a busy instance cannot 429 them.
	 */
	public boolean function isSkippedPath( string path="" ) {
		var value = Len( arguments.path ) ? arguments.path : requestPath();
		var first = ListFirst( Trim( value ), "/" );

		return ListFindNoCase( "healthcheck,ready,warmup", first ) > 0;
	}

	public boolean function isEnabled() {
		return variables.enabled;
	}

	public numeric function getMaxRequests() {
		return variables.maxRequests;
	}

	public numeric function getWindowSeconds() {
		return variables.windowSeconds;
	}

	public numeric function getBlockSeconds() {
		return variables.blockSeconds;
	}

	public numeric function getMaxEntries() {
		return variables.maxEntries;
	}

	public numeric function size() {
		return variables.entries.size();
	}

	public numeric function cleanup() {
		_cleanup( _now() );

		return size();
	}

	public void function clear() {
		variables.entries.clear();
		variables.blockLogCount.set( JavaCast( "int", 0 ) );
		variables.lastLogLine = "";
	}

	/**
	 * Test hook: pin the clock (epoch milliseconds). 0 or less returns to the system clock.
	 */
	public void function setNowMs( required numeric ms ) {
		variables.nowMsOverride = arguments.ms;
	}

	public numeric function blockLogCount() {
		return variables.blockLogCount.get();
	}

	public string function lastLogLine() {
		return variables.lastLogLine;
	}

	private any function _entryFor( required string key, required numeric now ) {
		// cleanup before the lookup, so an entry it drops is never handed out
		// and then reset while the next request already created a new one
		_maybeCleanup( arguments.now );
		var entry = variables.entries.get( arguments.key );
		if ( !IsNull( entry ) && IsStruct( entry ) ) {
			return entry;
		}

		if ( variables.entries.size() >= variables.maxEntries ) {
			_cleanup( arguments.now );
			entry = variables.entries.get( arguments.key );
			if ( !IsNull( entry ) && IsStruct( entry ) ) {
				return entry;
			}
			if ( variables.entries.size() >= variables.maxEntries ) {
				return "";
			}
		}

		var created  = _newEntry( arguments.now );
		var existing = variables.entries.putIfAbsent( arguments.key, created );
		if ( !IsNull( existing ) && IsStruct( existing ) ) {
			return existing;
		}

		return created;
	}

	private struct function _newEntry( required numeric now ) {
		return {
			  windowStart  = CreateObject( "java", "java.util.concurrent.atomic.AtomicLong" ).init( JavaCast( "long", arguments.now ) )
			, count        = CreateObject( "java", "java.util.concurrent.atomic.AtomicInteger" ).init( JavaCast( "int", 0 ) )
			, blockedUntil = CreateObject( "java", "java.util.concurrent.atomic.AtomicLong" ).init( JavaCast( "long", 0 ) )
		};
	}

	private void function _maybeCleanup( required numeric now ) {
		var last = variables.lastCleanup.get();
		if ( variables.entries.size() < variables.maxEntries
			&& ( arguments.now - last ) < variables.cleanupEveryMs ) {
			return;
		}
		if ( !variables.lastCleanup.compareAndSet( JavaCast( "long", last ), JavaCast( "long", arguments.now ) ) ) {
			return;
		}
		_cleanup( arguments.now );
	}

	private void function _cleanup( required numeric now ) {
		var iter = variables.entries.entrySet().iterator();
		while ( iter.hasNext() ) {
			var item  = iter.next();
			var entry = item.getValue();
			if ( !IsNull( entry ) && IsStruct( entry ) && _isExpired( entry, arguments.now ) ) {
				iter.remove();
			}
		}
	}

	private boolean function _isExpired( required any entry, required numeric now ) {
		var blockedUntil = arguments.entry.blockedUntil.get();
		// keep an entry that is still blocked
		if ( blockedUntil > arguments.now ) {
			return false;
		}
		// a block that has ended: the next request starts a new entry with a
		// fresh window, the same as the reset on the kept entry
		if ( blockedUntil > 0 ) {
			return true;
		}

		return ( arguments.now - arguments.entry.windowStart.get() ) >= variables.windowMs;
	}

	private void function _logBlock( required string ip, required string path, required numeric count, required numeric retryAfter ) {
		var msg = PREFIX()
			& " blocked ip=" & _clean( arguments.ip )
			& " path=" & _clean( arguments.path )
			& " count=" & Int( arguments.count )
			& " retryAfter=" & Int( arguments.retryAfter );

		variables.lastLogLine = msg;
		variables.blockLogCount.incrementAndGet();
		SystemOutput( msg, true );
		WriteLog( text=msg, type="warn", log="application" );
	}

	private string function _key( required string ip, required string path ) {
		var srcIp = Len( Trim( arguments.ip ) ) ? Trim( arguments.ip ) : "-";

		return srcIp & Chr( 31 ) & arguments.path;
	}

	private string function _pathKey( required string path ) {
		var value = Trim( arguments.path );
		var q     = Find( "?", value );
		if ( q ) {
			value = Left( value, q - 1 );
		}

		return value;
	}

	private struct function _allow() {
		return { allowed=true, retryAfter=0 };
	}

	private struct function _deny( required numeric retryAfter ) {
		return { allowed=false, retryAfter=Max( 1, Int( arguments.retryAfter ) ) };
	}

	private numeric function _retryAfterSeconds( required numeric until, required numeric now ) {
		return Ceiling( Max( 0, arguments.until - arguments.now ) / 1000 );
	}

	private numeric function _now() {
		if ( StructKeyExists( variables, "nowMsOverride" ) && IsNumeric( variables.nowMsOverride ) && variables.nowMsOverride > 0 ) {
			return variables.nowMsOverride;
		}

		return CreateObject( "java", "java.lang.System" ).currentTimeMillis();
	}

	private any function _first( required any value, required any fallback ) {
		if ( IsSimpleValue( arguments.value ) && Len( Trim( arguments.value ) ) ) {
			return arguments.value;
		}

		return arguments.fallback;
	}

	private boolean function _bool( required any value, required boolean fallback ) {
		var text = IsSimpleValue( arguments.value ) ? Trim( arguments.value ) : "";

		return IsBoolean( text ) ? text : arguments.fallback;
	}

	private numeric function _positive( required any value, required numeric fallback ) {
		var number = Val( arguments.value );

		return number > 0 ? Int( number ) : arguments.fallback;
	}

	private string function _clean( required string value ) {
		// keep the line greppable, and never keep a query string (or the keys in it)
		var text = _pathKey( arguments.value );
		text = Replace( Replace( text, """", "", "all" ), Chr( 10 ), " ", "all" );

		return ReReplace( text, "\s+", " ", "all" );
	}

}
