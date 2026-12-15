component extends="org.lucee.cfml.test.LuceeTestCase" labels="data-provider" {

	function beforeAll() {
		variables.dir = GetDirectoryFromPath( GetCurrentTemplatePath() );

		application action="update" mappings={
			"/services" : ExpandPath( dir & "../apps/updateserver-maven/services" )
		};
		variables.path = "/rest/update/provider/download/com.example.missing/1.2.3/";
	}

	private any function _limit() {
		var limit = new services.NotFoundLimit(
			  enabled       = true
			, maxNotFound   = 3
			, windowSeconds = 3600
			, blockSeconds  = 3600
			, maxEntries    = 50
		);
		limit.setNowMs( 1700000000000 );

		return limit;
	}

	private void function _misses( required any limit, required numeric n, string ip="203.0.113.10", string path=variables.path ) {
		for ( var i = 1; i <= arguments.n; i++ ) {
			arguments.limit.record( ip=arguments.ip, path=arguments.path );
		}
	}

	function run( testResults, testBox ) {

		describe( "NotFoundLimit: repeated bundle 404s per IP and path", function() {

			it( title="uses the documented defaults when no arguments or env vars are set", body=function() {
				var limit = new services.NotFoundLimit();

				expect( limit.isEnabled() ).toBeTrue();
				expect( limit.getMaxNotFound() ).toBe( 3 );
				expect( limit.getWindowSeconds() ).toBe( 3600 );
				expect( limit.getBlockSeconds() ).toBe( 3600 );
				expect( limit.getMaxEntries() ).toBe( 20000 );
			});

			it( title="falls back to the defaults for zero, negative or non-numeric values", body=function() {
				var limit = new services.NotFoundLimit(
					  enabled       = "maybe"
					, maxNotFound   = 0
					, windowSeconds = -5
					, blockSeconds  = "nope"
					, maxEntries    = 0
				);

				expect( limit.isEnabled() ).toBeTrue();
				expect( limit.getMaxNotFound() ).toBe( 3 );
				expect( limit.getWindowSeconds() ).toBe( 3600 );
				expect( limit.getBlockSeconds() ).toBe( 3600 );
				expect( limit.getMaxEntries() ).toBe( 20000 );
			});

			it( title="allows 3 bundle 404s and blocks from the 4th on with Retry-After 3600", body=function() {
				var limit = _limit();

				_misses( limit, 3 );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeTrue();

				limit.record( ip="203.0.113.10", path=variables.path );
				var blocked = limit.check( ip="203.0.113.10", path=variables.path );
				expect( blocked.allowed ).toBeFalse();
				expect( blocked.retryAfter ).toBe( 3600 );
				expect( limit.blockLogCount() ).toBe( 1 );
			});

			it( title="keeps the block for 60 minutes and allows the path again afterwards", body=function() {
				var limit = _limit();
				_misses( limit, 4 );

				limit.setNowMs( 1700000000000 + 1800000 );
				var mid = limit.check( ip="203.0.113.10", path=variables.path );
				expect( mid.allowed ).toBeFalse();
				expect( mid.retryAfter ).toBe( 1800 );

				limit.setNowMs( 1700000000000 + 3600001 );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeTrue();

				// a fresh window: 3 more 404s are allowed
				_misses( limit, 3 );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeTrue();
				limit.record( ip="203.0.113.10", path=variables.path );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeFalse();
			});

			it( title="does not block when the 404s are spread over more than the 60 minute window", body=function() {
				var limit = _limit();

				_misses( limit, 3 );
				limit.setNowMs( 1700000000000 + 3600001 );
				_misses( limit, 3 );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeTrue();
			});

			it( title="counts each path of the same IP on its own, and each IP of the same path on its own", body=function() {
				var limit = _limit();
				_misses( limit, 4 );

				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeFalse();
				expect( limit.check( ip="203.0.113.10", path="/rest/update/provider/download/other/1.0.0/" ).allowed ).toBeTrue();
				expect( limit.check( ip="198.51.100.20", path=variables.path ).allowed ).toBeTrue();
			});

			it( title="treats the same path with different query strings as one key, and never puts the query string in the log", body=function() {
				var limit = _limit();
				var qs    = "?webId=abc&webSecurityKey=secret-web&serverId=def&serverSecurityKey=secret-server";

				_misses( limit=limit, n=2, path=variables.path & qs );
				_misses( limit=limit, n=2, path=variables.path & "?jv=11.0.20" );

				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeFalse();
				expect( limit.lastLogLine() ).toInclude( "NOT_FOUND_LIMIT blocked ip=203.0.113.10" );
				expect( limit.lastLogLine() ).toInclude( "path=" & variables.path );
				expect( limit.lastLogLine() ).notToInclude( "?" );
				expect( limit.lastLogLine() ).notToInclude( "secret-web" );
				expect( limit.lastLogLine() ).notToInclude( "secret-server" );
			});

			it( title="logs once per block, not once per 404 recorded while blocked", body=function() {
				var limit = _limit();
				_misses( limit, 10 );
				expect( limit.blockLogCount() ).toBe( 1 );
			});

			it( title="can be turned off, and then never blocks or records a key", body=function() {
				var limit = new services.NotFoundLimit( enabled=false, maxNotFound=1 );
				limit.setNowMs( 1700000000000 );

				_misses( limit, 10 );
				expect( limit.check( ip="203.0.113.10", path=variables.path ).allowed ).toBeTrue();
				expect( limit.size() ).toBe( 0 );
			});

			it( title="drops expired keys and does not track a new key when the map is at its cap", body=function() {
				var limit = new services.NotFoundLimit(
					  enabled       = true
					, maxNotFound   = 3
					, windowSeconds = 3600
					, blockSeconds  = 3600
					, maxEntries    = 3
				);
				limit.setNowMs( 1700000000000 );

				limit.record( ip="203.0.113.1", path="/a" );
				limit.record( ip="203.0.113.2", path="/a" );
				limit.record( ip="203.0.113.3", path="/a" );
				expect( limit.size() ).toBe( 3 );

				limit.record( ip="203.0.113.4", path="/a" );
				expect( limit.size() ).toBe( 3 );

				limit.setNowMs( 1700000000000 + 3600001 );
				expect( limit.cleanup() ).toBe( 0 );
				limit.record( ip="203.0.113.4", path="/a" );
				expect( limit.size() ).toBe( 1 );
			});

		});
	}

}
