/**
 * MavenMatcher stand-in for the bundle lookup log tests. found is { "<bundle name>": { url="...", raw=false, sleep=0 } }:
 * findBundleUrl() answers the url for that name (only in the raw search when raw=true) after sleeping sleep ms.
 * Every call is kept in calls as "<name>|raw" or "<name>|simple".
 */
component {

	function init( struct found={} ) {
		variables.found = arguments.found;
		this.calls      = [];
		return this;
	}

	public function findBundleUrl( required string bundleName, string bundleVersion="latest", boolean rawSearch=false ) {
		ArrayAppend( this.calls, arguments.bundleName & "|" & ( arguments.rawSearch ? "raw" : "simple" ) );
		if ( !StructKeyExists( variables.found, arguments.bundleName ) ) {
			return "";
		}
		var entry = variables.found[ arguments.bundleName ];
		if ( Val( entry.sleep ?: 0 ) > 0 ) {
			sleep( entry.sleep );
		}
		return ( ( entry.raw ?: false ) == arguments.rawSearch ) ? entry.url : "";
	}

	public array function findLexUrls( required string bundleName, required string bundleVersion ) {
		return [];
	}

}
