/**
 * MavenMatcher stand-in: the jar is on no repository until publish() is called, then the raw search finds it.
 * Counts the lookups.
 */
component {

	function init( required string jarUrl ) {
		variables.jarUrl  = arguments.jarUrl;
		this.published    = false;
		this.lookups      = 0;
		return this;
	}

	public void function publish() {
		this.published = true;
	}

	public function findBundleUrl( required string bundleName, string bundleVersion="latest", boolean rawSearch=false ) {
		this.lookups++;
		return ( arguments.rawSearch && this.published ) ? variables.jarUrl : "";
	}

	public array function findLexUrls( required string bundleName, required string bundleVersion ) {
		return [];
	}

}
