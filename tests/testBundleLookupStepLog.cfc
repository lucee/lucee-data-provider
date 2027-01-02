/**
 * The bundle lookup (BundleDownloadService.findBundle): one record per outer lookup with the step that found the
 * bundle and the time of each step (getLastLookup(), the JSON line of BUNDLE_LOOKUP_LOG), and the steps listed in
 * lookupSkip (BUNDLE_LOOKUP_SKIP) that are not run.
 */
component extends="org.lucee.cfml.test.LuceeTestCase" labels="data-provider" {

	function beforeAll() {
		variables.dir = GetDirectoryFromPath( GetCurrentTemplatePath() );

		application action="update" mappings={
			"/services" : ExpandPath( dir & "../apps/updateserver-maven/services" )
		};
		variables.jarUrl = "https://maven.lucee-services.com/org/lucee/example.extension/1.0.0.1/example.extension-1.0.0.1.jar";

		variables.lexFile = GetTempDirectory() & "bundle-lookup-lex-" & CreateUniqueId() & ".lex";
		_writeLex( variables.lexFile, [
			{ path="jars/org.lucee.test.extension-1.2.3.4.jar", manifest={ "Bundle-SymbolicName"="org.lucee.test.extension", "Bundle-Version"="1.2.3.4" } }
		] );
	}

	function afterAll() {
		if ( FileExists( variables.lexFile ) ) FileDelete( variables.lexFile );
	}

	private function _service( required any matcher, string lookupSkip="", boolean lookupLog=false, any bundleCache ) {
		var args = {
			  extensionsCdnUrl    = ""
			, bundleS3Root        = ""
			, bundleCdnUrl        = ""
			, extensionMetaReader = new LDEV6953MetaStub()
			, mavenMatcher        = arguments.matcher
			, lexFallback         = !IsNull( arguments.bundleCache )
			, lookupSkip          = arguments.lookupSkip
			, lookupLog           = arguments.lookupLog
		};
		if ( !IsNull( arguments.bundleCache ) ) {
			args.bundleCache = arguments.bundleCache;
		}
		return new services.BundleDownloadService( argumentCollection=args );
	}

	private function _lexService( string lookupSkip="" ) {
		var matcher = new BundleLexMatcherStub( variables.lexFile, [ "org.lucee.test.extension" ] );
		return _service( matcher, arguments.lookupSkip, false, new BundleCacheMemoryStub() );
	}

	function run( testResults, testBox ) {

		describe( "Bundle lookup: the record of a lookup", function() {

			it( title="names the step that found the bundle, and the cache for the next lookup", body=function() {
				var matcher = new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=false } } );
				var service = _service( matcher );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( variables.jarUrl );
				var rec = service.getLastLookup();
				expect( rec.event ).toBe( "bundleLookup" );
				expect( rec.bundle ).toBe( "example.extension" );
				expect( rec.version ).toBe( "1.0.0.1" );
				expect( rec.hit ).toBe( "simple" );
				expect( rec.ms ).toBeGTE( 0 );
				expect( StructKeyList( rec.steps ) ).toBe( "cache,simple" );
				expect( rec.steps.simple.ms ).toBeGTE( 0 );

				service.findBundle( "example.extension", "1.0.0.1" );
				rec = service.getLastLookup();
				expect( rec.hit ).toBe( "cache" );
				expect( StructKeyList( rec.steps ) ).toBe( "cache" );
			});

			it( title="hit is raw when only the raw search finds it", body=function() {
				var service = _service( new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=true } } ) );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( variables.jarUrl );
				expect( service.getLastLookup().hit ).toBe( "raw" );
				expect( StructKeyList( service.getLastLookup().steps ) ).toBe( "cache,simple,raw" );
			});

			it( title="hit is none for a 404 and cache-miss for the remembered 404", body=function() {
				var service = _service( new BundleLookupMatcherStub() );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( "" );
				expect( service.getLastLookup().hit ).toBe( "none" );
				expect( StructKeyList( service.getLastLookup().steps ) ).toBe( "cache,simple,raw,rename,bundleCache,lex" );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( "" );
				expect( service.getLastLookup().hit ).toBe( "cache-miss" );
				expect( StructKeyList( service.getLastLookup().steps ) ).toBe( "cache" );
			});

			it( title="hit is bundleCache for a jar that is in the bundle cache, lex when it is unpacked from a lex", body=function() {
				var cache   = new BundleCacheMemoryStub();
				var matcher = new BundleLexMatcherStub( variables.lexFile, [ "org.lucee.test.extension" ] );

				var first = _service( matcher, "", false, cache );
				expect( first.findBundle( "org.lucee.test.extension", "1.2.3.4" ).cacheObject ).notToBe( "" );
				expect( first.getLastLookup().hit ).toBe( "lex" );

				// another instance: the jar is in the bucket by now
				var second = _service( matcher, "", false, cache );
				expect( second.findBundle( "org.lucee.test.extension", "1.2.3.4" ).cacheObject ).notToBe( "" );
				expect( second.getLastLookup().hit ).toBe( "bundleCache" );
			});

			it( title="is written as one JSON line with lower case keys", body=function() {
				var service = _service( new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=false } } ), "", true );
				service.findBundle( "example.extension", "1.0.0.1" );

				var line = SerializeJson( service.getLastLookup() );
				expect( line ).toInclude( '"event":"bundleLookup"' );
				expect( line ).toInclude( '"bundle":"example.extension"' );
				expect( line ).toInclude( '"hit":"simple"' );
				expect( line ).toInclude( '"steps":{"cache":{"ms":' );
				expect( line ).notToInclude( Chr( 10 ) );
				expect( IsJson( line ) ).toBeTrue();
			});

			it( title="counts the time of the alias lookup for the alias step only", body=function() {
				// image.extension is published as org.lucee.image.extension: found by the nested lookup of the alias
				var matcher = new BundleLookupMatcherStub( { "org.lucee.image.extension": { url=variables.jarUrl, raw=false, sleep=60 } } );
				var service = _service( matcher );

				expect( service.findBundle( "image.extension", "1.0.0.1" ).url ).toBe( variables.jarUrl );
				var rec = service.getLastLookup();
				expect( rec.hit ).toBe( "alias" );
				expect( StructKeyList( rec.steps ) ).toBe( "cache,simple,raw,alias" );
				expect( rec.steps.alias.ms ).toBeGTE( 55 );
				expect( rec.steps.simple.ms ).toBeLT( 55 );
				expect( rec.steps.raw.ms ).toBeLT( 55 );
				expect( rec.ms ).toBeGTE( rec.steps.alias.ms );
				// the nested lookup is no lookup of its own
				expect( StructKeyExists( rec.steps, "cache" ) ).toBeTrue();
				expect( ArrayToList( matcher.calls ) ).toBe( "image.extension|simple,image.extension|raw,org.lucee.image.extension|simple" );
			});

			it( title="hibernate.extension and org.lucee.hibernate.extension are aliases in both directions", body=function() {
				var legacyUrl = "https://maven.lucee-services.com/org/lucee/hibernate.extension/3.5.5.89/hibernate.extension-3.5.5.89.jar";
				var renamedUrl = "https://repo1.maven.org/maven2/org/lucee/hibernate-extension/5.6.15.24/hibernate-extension-5.6.15.24.jar";
				var matcher = new BundleLookupMatcherStub( { "org.lucee.hibernate.extension": { url=renamedUrl, raw=false } } );
				var service = _service( matcher );

				expect( service.findBundle( "hibernate.extension", "5.6.15.24" ).url ).toBe( renamedUrl );
				expect( service.getLastLookup().hit ).toBe( "alias" );

				var reverse = _service( new BundleLookupMatcherStub( { "hibernate.extension": { url=legacyUrl, raw=false } } ) );
				expect( reverse.findBundle( "org.lucee.hibernate.extension", "3.5.5.89" ).url ).toBe( legacyUrl );
				expect( reverse.getLastLookup().hit ).toBe( "alias" );

				var both = _service( new BundleLookupMatcherStub( {
					"hibernate.extension": { url=legacyUrl, raw=false },
					"org.lucee.hibernate.extension": { url=renamedUrl, raw=false }
				} ) );
				expect( both.findBundle( "hibernate.extension", "3.5.5.89" ).url ).toBe( legacyUrl );
				expect( both.getLastLookup().hit ).toBe( "simple" );
			});

			it( title="counts the time of the renamed lookup for the rename step only", body=function() {
				var matcher = new BundleLookupMatcherStub( { "org.my.package": { url=variables.jarUrl, raw=true, sleep=60 } } );
				var service = _service( matcher );

				expect( service.findBundle( "org-my-package", "1.0.0.1" ).url ).toBe( variables.jarUrl );
				var rec = service.getLastLookup();
				expect( rec.hit ).toBe( "rename" );
				expect( StructKeyList( rec.steps ) ).toBe( "cache,simple,raw,rename" );
				expect( rec.steps.rename.ms ).toBeGTE( 55 );
				expect( rec.steps.simple.ms ).toBeLT( 55 );
				expect( rec.steps.raw.ms ).toBeLT( 55 );
			});

		});

		describe( "Bundle lookup: the skip list", function() {

			it( title="is empty by default, and every step runs", body=function() {
				var service = _service( new BundleLookupMatcherStub() );

				expect( service.getLookupSkip() ).toBe( "" );
				expect( service.getSkippedSteps() ).toBeEmpty();
				expect( service.getLookupLog() ).toBe( false ); // _service() turns the line off, the default is below
				expect( new services.BundleDownloadService( mavenMatcher=new BundleLookupMatcherStub() ).getLookupLog() ).toBe( true );
			});

			it( title="skipping lex makes a bundle that is only in a lex a 404, the default finds it", body=function() {
				expect( _lexService().findBundle( "org.lucee.test.extension", "1.2.3.4" ).cacheObject ).notToBe( "" );

				var service = _lexService( "lex" );
				var b = service.findBundle( "org.lucee.test.extension", "1.2.3.4" );
				expect( b.url ).toBe( "" );
				expect( b.cacheObject ).toBe( "" );
				expect( service.getLastLookup().hit ).toBe( "none" );
				expect( StructKeyExists( service.getLastLookup().steps, "lex" ) ).toBeFalse();
			});

			it( title="skips simple and raw, so a jar on the repository is not looked up", body=function() {
				var matcher = new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=false } } );
				var service = _service( matcher, "simple,raw" );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( "" );
				expect( matcher.calls ).toBeEmpty();
				expect( service.getLastLookup().hit ).toBe( "none" );
				expect( StructKeyList( service.getLastLookup().steps ) ).toBe( "cache,rename,bundleCache,lex" );
			});

			it( title="skips only the raw search when asked to", body=function() {
				var matcher = new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=true } } );

				expect( _service( matcher, "raw" ).findBundle( "example.extension", "1.0.0.1" ).url ).toBe( "" );
				expect( ArrayToList( matcher.calls ) ).toBe( "example.extension|simple,example-extension|simple" ); // the rename lookup too
				expect( _service( new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=true } } ), "" ).findBundle( "example.extension", "1.0.0.1" ).url ).toBe( variables.jarUrl );
			});

			it( title="skips alias and rename", body=function() {
				var found = { "org.lucee.image.extension": { url=variables.jarUrl, raw=false } };

				expect( _service( new BundleLookupMatcherStub( found ), "alias" ).findBundle( "image.extension", "1.0.0.1" ).url ).toBe( "" );
				var renamed = { "org.my.package": { url=variables.jarUrl, raw=false } };
				expect( _service( new BundleLookupMatcherStub( renamed ), "rename" ).findBundle( "org-my-package", "1.0.0.1" ).url ).toBe( "" );
				expect( _service( new BundleLookupMatcherStub( renamed ), "" ).findBundle( "org-my-package", "1.0.0.1" ).url ).toBe( variables.jarUrl );
			});

			it( title="skips the steps inside the alias and rename lookups too", body=function() {
				// the alias lookup would find it with a raw search, raw is skipped there as well
				var matcher = new BundleLookupMatcherStub( { "org.lucee.image.extension": { url=variables.jarUrl, raw=true } } );
				var service = _service( matcher, "raw" );

				expect( service.findBundle( "image.extension", "1.0.0.1" ).url ).toBe( "" );
				expect( ArrayToList( matcher.calls ) ).notToInclude( "|raw" );
			});

			it( title="skipping bundleCache leaves the lex step to find the jar", body=function() {
				var service = _lexService( "bundleCache" );
				expect( service.findBundle( "org.lucee.test.extension", "1.2.3.4" ).cacheObject ).notToBe( "" );
				expect( service.getLastLookup().hit ).toBe( "lex" );
				expect( StructKeyExists( service.getLastLookup().steps, "bundleCache" ) ).toBeFalse();
			});

			it( title="cannot skip the cache", body=function() {
				var matcher = new BundleLookupMatcherStub( { "example.extension": { url=variables.jarUrl, raw=false } } );
				var service = _service( matcher, "cache" );

				expect( service.getSkippedSteps() ).toBeEmpty();
				expect( service.getUnknownSkipSteps() ).toBe( [ "cache" ] );

				expect( service.findBundle( "example.extension", "1.0.0.1" ).url ).toBe( variables.jarUrl );
				service.findBundle( "example.extension", "1.0.0.1" );
				expect( service.getLastLookup().hit ).toBe( "cache" );
				expect( matcher.calls ).toHaveLength( 1 );
			});

			it( title="ignores case and blanks, and an unknown name is only reported", body=function() {
				var service = _service( new BundleLookupMatcherStub(), "  LEX , bundlecache,, nope,Raw " );

				var skipped = service.getSkippedSteps();
				ArraySort( skipped, "text" );
				expect( skipped ).toBe( [ "bundleCache", "lex", "raw" ] );
				expect( service.getUnknownSkipSteps() ).toBe( [ "nope" ] );

				service.findBundle( "example.extension", "1.0.0.1" );
				expect( StructKeyList( service.getLastLookup().steps ) ).toBe( "cache,simple,rename" );
			});

		});
	}

	// a .lex (zip) with jars that have the given manifest headers
	private void function _writeLex( required string file, required array jars ) {
		var out = CreateObject( "java", "java.util.zip.ZipOutputStream" ).init( CreateObject( "java", "java.io.FileOutputStream" ).init( arguments.file ) );
		try {
			out.putNextEntry( CreateObject( "java", "java.util.zip.ZipEntry" ).init( "META-INF/MANIFEST.MF" ) );
			out.write( CharsetDecode( "Manifest-Version: 1.0#Chr(13)##Chr(10)#name: test#Chr(13)##Chr(10)##Chr(13)##Chr(10)#", "UTF-8" ) );
			out.closeEntry();
			for ( var jar in arguments.jars ) {
				out.putNextEntry( CreateObject( "java", "java.util.zip.ZipEntry" ).init( jar.path ) );
				out.write( _jarBytes( jar.manifest ) );
				out.closeEntry();
			}
		} finally {
			out.close();
		}
	}

	private binary function _jarBytes( required struct headers ) {
		var mf = "Manifest-Version: 1.0#Chr(13)##Chr(10)#";
		for ( var k in arguments.headers ) {
			mf &= k & ": " & arguments.headers[ k ] & Chr(13) & Chr(10);
		}
		mf &= Chr(13) & Chr(10);
		var bos = CreateObject( "java", "java.io.ByteArrayOutputStream" ).init();
		var zos = CreateObject( "java", "java.util.zip.ZipOutputStream" ).init( bos );
		zos.putNextEntry( CreateObject( "java", "java.util.zip.ZipEntry" ).init( "META-INF/MANIFEST.MF" ) );
		zos.write( CharsetDecode( mf, "UTF-8" ) );
		zos.closeEntry();
		zos.putNextEntry( CreateObject( "java", "java.util.zip.ZipEntry" ).init( "readme.txt" ) );
		zos.write( CharsetDecode( "test", "UTF-8" ) );
		zos.closeEntry();
		zos.close();
		return bos.toByteArray();
	}

}
