component extends="org.lucee.cfml.test.LuceeTestCase" labels="data-provider" {

	function beforeAll() {
		variables.dir = GetDirectoryFromPath( GetCurrentTemplatePath() );

		application action="update" mappings={
			"/services" : ExpandPath( dir & "../apps/updateserver-maven/services" )
		};
	}

	private any function _ctl() {
		var ctl = new services.FloodControl(
			  enabled       = true
			, maxRequests   = 10
			, windowSeconds = 60
			, blockSeconds  = 300
			, maxEntries    = 50
		);
		ctl.setNowMs( 1700000000000 );

		return ctl;
	}

	function run( testResults, testBox ) {

		describe( "FloodControl: request limits per IP and path", function() {

			it( title="uses the documented defaults when no arguments or env vars are set", body=function() {
				var ctl = new services.FloodControl();

				expect( ctl.isEnabled() ).toBeTrue();
				expect( ctl.getMaxRequests() ).toBe( 10 );
				expect( ctl.getWindowSeconds() ).toBe( 60 );
				expect( ctl.getBlockSeconds() ).toBe( 3600 );
				expect( ctl.getMaxEntries() ).toBe( 20000 );
			});

			it( title="falls back to the defaults for zero, negative or non-numeric values", body=function() {
				var ctl = new services.FloodControl(
					  enabled       = "maybe"
					, maxRequests   = 0
					, windowSeconds = -5
					, blockSeconds  = "nope"
					, maxEntries    = 0
				);

				expect( ctl.isEnabled() ).toBeTrue();
				expect( ctl.getMaxRequests() ).toBe( 10 );
				expect( ctl.getWindowSeconds() ).toBe( 60 );
				expect( ctl.getBlockSeconds() ).toBe( 3600 );
				expect( ctl.getMaxEntries() ).toBe( 20000 );
			});

			it( title="allows up to the threshold in the window and blocks the next request with Retry-After", body=function() {
				var ctl  = _ctl();
				var last = "";

				for ( var i = 1; i <= 10; i++ ) {
					last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/org.lucee.mssql/12.6.3.jre11/" );
					expect( last.allowed ).toBeTrue();
					expect( last.retryAfter ).toBe( 0 );
				}

				last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/org.lucee.mssql/12.6.3.jre11/" );
				expect( last.allowed ).toBeFalse();
				expect( last.retryAfter ).toBe( 300 );
			});

			it( title="keeps blocking for the cooldown, even after the original window would have ended", body=function() {
				var ctl = _ctl();
				for ( var i = 1; i <= 11; i++ ) {
					ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				}

				ctl.setNowMs( 1700000000000 + 90000 );
				var mid = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				expect( mid.allowed ).toBeFalse();
				expect( mid.retryAfter ).toBe( 210 );

				ctl.setNowMs( 1700000000000 + 300001 );
				var after = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				expect( after.allowed ).toBeTrue();
				expect( after.retryAfter ).toBe( 0 );
			});

			it( title="counts each path of the same IP on its own, and each IP of the same path on its own", body=function() {
				var ctl = _ctl();
				for ( var i = 1; i <= 10; i++ ) {
					expect( ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" ).allowed ).toBeTrue();
				}
				expect( ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" ).allowed ).toBeFalse();
				expect( ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/b" ).allowed ).toBeTrue();
				expect( ctl.check( ip="198.51.100.20", path="/rest/update/provider/download/a" ).allowed ).toBeTrue();
			});

			it( title="treats the same path with different query strings as one key, and never puts the query string in the key or the log", body=function() {
				var ctl  = _ctl();
				var path = "/rest/update/provider/download/org.lucee.mssql/12.6.3.jre11/";
				var qs   = "webId=abc&webSecurityKey=secret-web&serverId=def&serverSecurityKey=secret-server&allowRedirect=true";

				for ( var i = 1; i <= 10; i++ ) {
					expect( ctl.check( ip="203.0.113.10", path=path & "?" & qs ).allowed ).toBeTrue();
				}

				var blocked = ctl.check( ip="203.0.113.10", path=path & "?jv=11.0.20" );
				expect( blocked.allowed ).toBeFalse();
				expect( ctl.blockLogCount() ).toBe( 1 );
				expect( ctl.lastLogLine() ).toInclude( "FLOOD_CONTROL blocked ip=203.0.113.10" );
				expect( ctl.lastLogLine() ).toInclude( "path=" & path );
				expect( ctl.lastLogLine() ).notToInclude( "?" );
				expect( ctl.lastLogLine() ).notToInclude( "webSecurityKey" );
				expect( ctl.lastLogLine() ).notToInclude( "serverSecurityKey" );
				expect( ctl.lastLogLine() ).notToInclude( "secret-web" );
				expect( ctl.lastLogLine() ).notToInclude( "secret-server" );
			});

			it( title="logs once per block, not once per blocked request, and logs again only for a later block", body=function() {
				var ctl = _ctl();
				for ( var i = 1; i <= 25; i++ ) {
					ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				}
				expect( ctl.blockLogCount() ).toBe( 1 );

				ctl.setNowMs( 1700000000000 + 300001 );
				var allowed = 0;
				var denied  = 0;
				for ( var j = 1; j <= 20; j++ ) {
					var again = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
					if ( again.allowed ) {
						allowed++;
					} else {
						denied++;
					}
				}
				expect( allowed ).toBe( 10 );
				expect( denied ).toBe( 10 );
				expect( ctl.blockLogCount() ).toBe( 2 );
			});

			it( title="does not count /healthcheck/, /ready/ or /warmup/, even past the threshold", body=function() {
				var ctl = _ctl();
				for ( var i = 1; i <= 25; i++ ) {
					expect( ctl.check( ip="203.0.113.10", path="/healthcheck/" ).allowed ).toBeTrue();
					expect( ctl.check( ip="203.0.113.10", path="/ready/" ).allowed ).toBeTrue();
					expect( ctl.check( ip="203.0.113.10", path="/warmup/" ).allowed ).toBeTrue();
				}
				expect( ctl.size() ).toBe( 0 );
				expect( ctl.blockLogCount() ).toBe( 0 );
			});

			it( title="can be turned off, and then never blocks or records a key", body=function() {
				var ctl = new services.FloodControl(
					  enabled       = false
					, maxRequests   = 1
					, windowSeconds = 60
					, blockSeconds  = 300
					, maxEntries    = 50
				);
				ctl.setNowMs( 1700000000000 );

				for ( var i = 1; i <= 20; i++ ) {
					expect( ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" ).allowed ).toBeTrue();
				}
				expect( ctl.isEnabled() ).toBeFalse();
				expect( ctl.size() ).toBe( 0 );
			});

			it( title="clientIp uses the first X-Forwarded-For hop and falls back to REMOTE_ADDR", body=function() {
				var ctl = _ctl();

				expect( ctl.clientIp( forwardedFor="203.0.113.10, 192.0.2.1", remoteAddr="127.0.0.1" ) ).toBe( "203.0.113.10" );
				expect( ctl.clientIp( forwardedFor="  198.51.100.20  ", remoteAddr="127.0.0.1" ) ).toBe( "198.51.100.20" );
				expect( ctl.clientIp( forwardedFor="", remoteAddr="192.0.2.9" ) ).toBe( "192.0.2.9" );
				expect( ctl.clientIp( forwardedFor="   ", remoteAddr="  192.0.2.9  " ) ).toBe( "192.0.2.9" );
			});

			it( title="requestPath joins script name and path info and drops a query string", body=function() {
				var ctl = _ctl();

				expect( ctl.requestPath( scriptName="/rest/UpdateProvider.cfc", pathInfo="/download/org.lucee.mssql/12.6.3.jre11/" ) )
					.toBe( "/rest/UpdateProvider.cfc/download/org.lucee.mssql/12.6.3.jre11/" );
				expect( ctl.requestPath( scriptName="/rest/update/provider/download/a", pathInfo="" ) )
					.toBe( "/rest/update/provider/download/a" );
				expect( ctl.requestPath( scriptName="/rest/update/provider/download/a?webSecurityKey=secret", pathInfo="" ) )
					.toBe( "/rest/update/provider/download/a" );
			});

			it( title="blocks for one hour by default, and Retry-After counts down during the block", body=function() {
				var ctl = new services.FloodControl( enabled=true, maxRequests=10, windowSeconds=60, maxEntries=50 );
				ctl.setNowMs( 1700000000000 );
				var last = "";
				for ( var i = 1; i <= 11; i++ ) {
					last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				}
				expect( last.allowed ).toBeFalse();
				expect( last.retryAfter ).toBe( 3600 );

				// still blocked after the old 300 second cooldown, and after the window
				ctl.setNowMs( 1700000000000 + 300001 );
				last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				expect( last.allowed ).toBeFalse();
				expect( last.retryAfter ).toBe( 3300 );

				ctl.setNowMs( 1700000000000 + 3599999 );
				last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				expect( last.allowed ).toBeFalse();
				expect( last.retryAfter ).toBe( 1 );

				// other paths and other IPs are still served while it is blocked
				expect( ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/b" ).allowed ).toBeTrue();
				expect( ctl.check( ip="198.51.100.20", path="/rest/update/provider/download/a" ).allowed ).toBeTrue();

				ctl.setNowMs( 1700000000000 + 3600001 );
				last = ctl.check( ip="203.0.113.10", path="/rest/update/provider/download/a" );
				expect( last.allowed ).toBeTrue();
				expect( last.retryAfter ).toBe( 0 );
			});

			it( title="drops entries whose block has ended, so blocked keys do not pile up", body=function() {
				var ctl = new services.FloodControl(
					  enabled       = true
					, maxRequests   = 10
					, windowSeconds = 60
					, blockSeconds  = 3600
					, maxEntries    = 3
				);
				ctl.setNowMs( 1700000000000 );
				for ( var k = 1; k <= 3; k++ ) {
					for ( var i = 1; i <= 11; i++ ) {
						ctl.check( ip="203.0.113.#k#", path="/a" );
					}
				}
				expect( ctl.size() ).toBe( 3 );

				// still blocked: kept
				ctl.setNowMs( 1700000000000 + 1800000 );
				expect( ctl.cleanup() ).toBe( 3 );

				// block ended: dropped, and a new key is stored again
				ctl.setNowMs( 1700000000000 + 3600001 );
				expect( ctl.cleanup() ).toBe( 0 );
				expect( ctl.check( ip="203.0.113.9", path="/a" ).allowed ).toBeTrue();
				expect( ctl.size() ).toBe( 1 );

				// a key whose block ended starts a fresh window: 10 allowed, the 11th blocked
				var allowed = 0;
				for ( var j = 1; j <= 11; j++ ) {
					if ( ctl.check( ip="203.0.113.1", path="/a" ).allowed ) {
						allowed++;
					}
				}
				expect( allowed ).toBe( 10 );
			});

			it( title="drops expired keys and fails open for a new key when the map is at its cap", body=function() {
				var ctl = new services.FloodControl(
					  enabled       = true
					, maxRequests   = 10
					, windowSeconds = 60
					, blockSeconds  = 300
					, maxEntries    = 3
				);
				ctl.setNowMs( 1700000000000 );

				expect( ctl.check( ip="203.0.113.1", path="/a" ).allowed ).toBeTrue();
				expect( ctl.check( ip="203.0.113.2", path="/a" ).allowed ).toBeTrue();
				expect( ctl.check( ip="203.0.113.3", path="/a" ).allowed ).toBeTrue();
				expect( ctl.size() ).toBe( 3 );

				var fourth = ctl.check( ip="203.0.113.4", path="/a" );
				expect( fourth.allowed ).toBeTrue();
				expect( ctl.size() ).toBe( 3 );

				ctl.setNowMs( 1700000000000 + 60000 );
				expect( ctl.cleanup() ).toBe( 0 );
				expect( ctl.check( ip="203.0.113.5", path="/a" ).allowed ).toBeTrue();
				expect( ctl.size() ).toBe( 1 );
			});

		});
	}

}
