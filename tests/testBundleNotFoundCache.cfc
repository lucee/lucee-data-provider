component extends="org.lucee.cfml.test.LuceeTestCase" labels="data-provider" {

	function beforeAll() {
		variables.dir = GetDirectoryFromPath( GetCurrentTemplatePath() );

		application action="update" mappings={
			"/services" : ExpandPath( dir & "../apps/updateserver-maven/services" )
		};
		variables.jarUrl = "https://maven.lucee-services.com/org/lucee/example.extension/1.0.0.1-SNAPSHOT/example.extension-1.0.0.1-SNAPSHOT.jar";
	}

	private function _service( required any matcher, numeric notFoundSeconds ) {
		var args = {
			  extensionsCdnUrl = ""
			, bundleS3Root     = ""
			, bundleCdnUrl     = ""
			, mavenMatcher     = arguments.matcher
			, lexFallback      = false
		};
		if ( !IsNull( arguments.notFoundSeconds ) ) {
			args.notFoundSeconds = arguments.notFoundSeconds;
		}
		return new services.BundleDownloadService( argumentCollection=args );
	}

	function run( testResults, testBox ) {

		describe( "Bundle download: a bundle that was not found", function() {

			it( title="is remembered for 10 minutes by default", body=function() {
				var matcher = new BundleLateUploadMatcherStub( variables.jarUrl );
				var service = _service( matcher );

				expect( service.getNotFoundSeconds() ).toBe( 600 );

				var miss = service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" );
				expect( miss.url ).toBe( "" );
				expect( DateDiff( "s", Now(), miss.cacheExpires ) ).toBeLTE( 600 );

				// published right after the miss: the miss is still remembered, no new lookup
				matcher.publish();
				var lookups = matcher.lookups;
				expect( service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" ).url ).toBe( "" );
				expect( matcher.lookups ).toBe( lookups );
			});

			it( title="is looked up again once notFoundSeconds are over", body=function() {
				var matcher = new BundleLateUploadMatcherStub( variables.jarUrl );
				var service = _service( matcher, 1 );

				expect( service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" ).url ).toBe( "" );
				matcher.publish();
				sleep( 2100 );
				expect( service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" ).url ).toBe( variables.jarUrl );
			});

			it( title="is not remembered with notFoundSeconds=0", body=function() {
				var matcher = new BundleLateUploadMatcherStub( variables.jarUrl );
				var service = _service( matcher, 0 );

				expect( service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" ).url ).toBe( "" );
				matcher.publish();
				expect( service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" ).url ).toBe( variables.jarUrl );
			});

			it( title="a found bundle is remembered for good", body=function() {
				var matcher = new BundleLateUploadMatcherStub( variables.jarUrl );
				matcher.publish();
				var service = _service( matcher, 0 );

				var hit = service.findBundle( "example.extension", "1.0.0.1-SNAPSHOT" );
				expect( hit.url ).toBe( variables.jarUrl );
				expect( hit.cacheExpires ).toBe( "never" );
			});

		});
	}

}
