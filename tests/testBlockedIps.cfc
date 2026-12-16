component extends="org.lucee.cfml.test.LuceeTestCase" labels="data-provider" {

	function beforeAll() {
		variables.dir = GetDirectoryFromPath( GetCurrentTemplatePath() );

		application action="update" mappings={
			"/services" : ExpandPath( dir & "../apps/updateserver-maven/services" )
		};
	}

	function run( testResults, testBox ) {

		describe( "BlockedIps: client IPs blocked by BLOCKED_IPS", function() {

			it( title="is inactive when BLOCKED_IPS is empty", body=function() {
				var blocked = new services.BlockedIps( blockedIps="" );

				expect( blocked.isActive() ).toBeFalse();
				expect( blocked.size() ).toBe( 0 );
				expect( blocked.isBlocked( ip="203.0.113.10" ) ).toBeFalse();
			});

			it( title="blocks exact IPv4 addresses, ignoring spaces around the commas", body=function() {
				var blocked = new services.BlockedIps( blockedIps=" 203.0.113.10,198.51.100.20 ,, " );

				expect( blocked.isActive() ).toBeTrue();
				expect( blocked.size() ).toBe( 2 );
				expect( blocked.isBlocked( ip="203.0.113.10" ) ).toBeTrue();
				expect( blocked.isBlocked( ip=" 198.51.100.20 " ) ).toBeTrue();
				expect( blocked.isBlocked( ip="203.0.113.11" ) ).toBeFalse();
				expect( blocked.isBlocked( ip="" ) ).toBeFalse();
			});

			it( title="blocks IPv4 CIDR ranges, including addresses above 127.x", body=function() {
				var blocked = new services.BlockedIps( blockedIps="192.0.2.0/24, 10.0.0.0/8, 200.1.2.3/32" );

				expect( blocked.size() ).toBe( 3 );
				expect( blocked.isBlocked( ip="192.0.2.1" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="192.0.2.255" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="192.0.3.0" ) ).toBeFalse();
				expect( blocked.isBlocked( ip="10.200.3.4" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="11.0.0.1" ) ).toBeFalse();
				expect( blocked.isBlocked( ip="200.1.2.3" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="200.1.2.4" ) ).toBeFalse();
			});

			it( title="matches IPv6 addresses case-insensitively, in brackets, and IPv4-mapped", body=function() {
				var blocked = new services.BlockedIps( blockedIps="2001:DB8::1, 203.0.113.10" );

				expect( blocked.isBlocked( ip="2001:db8::1" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="[2001:db8::1]" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="2001:db8::2" ) ).toBeFalse();
				expect( blocked.isBlocked( ip="::ffff:203.0.113.10" ) ).toBeTrue();
			});

			it( title="ignores entries that are not an IP or range", body=function() {
				var blocked = new services.BlockedIps( blockedIps="not-an-ip, 999.1.1.1, 192.0.2.0/33, 192.0.2.0/x, 203.0.113.10" );

				expect( blocked.size() ).toBe( 1 );
				expect( blocked.invalidCount() ).toBe( 4 );
				expect( blocked.isBlocked( ip="203.0.113.10" ) ).toBeTrue();
				expect( blocked.isBlocked( ip="not-an-ip" ) ).toBeFalse();
			});

		});
	}

}
