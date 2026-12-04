/**
 * MavenMatcher stand-in: the image extension jar is published as org.lucee.image.extension,
 * not as image.extension. findLexUrls stays unused if the Maven synonym is found first.
 */
component {

	this.lexLookups = 0;

	public function findBundleUrl( required string bundleName, string bundleVersion="latest", boolean rawSearch=false ) {
		if ( arguments.bundleName == "org.lucee.image.extension" && arguments.bundleVersion == "latest" ) {
			return "https://maven.lucee-services.com/org/lucee/org.lucee.image.extension/2.0.0.33/org.lucee.image.extension-2.0.0.33.jar";
		}
		return "";
	}

	public array function findLexUrls( required string bundleName, required string bundleVersion ) {
		this.lexLookups++;
		return [];
	}

}
