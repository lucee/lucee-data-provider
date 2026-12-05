// Names of the Lucee core build files (org.lucee:lucee) in the two layouts of the
// lucee-downloads bucket, shared by the Maven bridge worker and the cdn worker:
//
//   legacy flat name (bucket root)      Maven layout
//   lucee-6.2.0.321.jar                 org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.jar
//   lucee-light-6.2.0.321.jar           org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar
//   lucee-zero-6.2.0.321.jar            org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-zero.jar
//   6.2.0.321.lco                       org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.lco
//   lucee-6.2.0.321.war                 org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.war
//   lucee-express-6.2.0.321.zip         org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-express.zip
//   forgebox-6.2.0.321.zip              org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-forgebox.zip
//   forgebox-light-6.2.0.321.zip        org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-forgebox-light.zip
//
// The Maven bridge maps Maven -> flat (its fallback to the flat bucket names); the cdn worker maps
// flat -> Maven so both store one copy in R2. Checksum files (.sha256, .sha512, ...) are never
// mapped flat -> Maven: their content names the file (`<hash>  6.2.0.321.lco`), so the two layouts
// hold different bytes.

export const CORE_GROUP_PATH = "org/lucee/lucee";

/** a Lucee version as used in the file names: 6.2.0.321, 4.5.5.006, 7.1.4.1-SNAPSHOT, 8.0.0.310-RC (qualifiers are upper case, classifiers lower case) */
const VERSION = "(\\d+\\.\\d+\\.\\d+\\.\\d+(?:-[A-Z]+)?)";

export interface CoreFile {
	version: string;
	/** "", "light", "zero", "express", "forgebox", "forgebox-light" */
	classifier: string;
	extension: string;
}

function lower(value: string): string {
	return value.toLowerCase();
}

/**
 * Legacy flat name of a core build file. This is the rule the bridge has always used for its
 * fallback (any classifier / extension), so it is kept as general as before.
 */
export function legacyCoreFileName(version: string, classifier: string, extension: string): string {
	if (lower(extension) === "lco" && !classifier.length) return `${version}.lco`;
	if (lower(classifier).startsWith("forgebox")) return `${classifier}-${version}.${extension}`;
	if (classifier.length) return `lucee-${classifier}-${version}.${extension}`;
	return `lucee-${version}.${extension}`;
}

/** Maven-layout path of a core build file: org/lucee/lucee/<v>/lucee-<v>[-<classifier>].<ext> */
export function mavenCorePath(file: CoreFile): string {
	const name = `lucee-${file.version}${file.classifier.length ? "-" + file.classifier : ""}.${file.extension}`;
	return `${CORE_GROUP_PATH}/${file.version}/${name}`;
}

// the flat names that have a Maven-layout twin; everything else in the bucket root
// (installers, lucee-dependencies-*.zip, poms, checksum files, ...) has none
const FLAT_PATTERNS: { re: RegExp; file: (m: RegExpMatchArray) => CoreFile }[] = [
	{ re: new RegExp(`^${VERSION}\\.lco$`), file: (m) => ({ version: m[1], classifier: "", extension: "lco" }) },
	{ re: new RegExp(`^lucee-${VERSION}\\.(jar|war)$`), file: (m) => ({ version: m[1], classifier: "", extension: m[2] }) },
	{ re: new RegExp(`^lucee-(light|zero)-${VERSION}\\.jar$`), file: (m) => ({ version: m[2], classifier: m[1], extension: "jar" }) },
	{ re: new RegExp(`^lucee-express-${VERSION}\\.zip$`), file: (m) => ({ version: m[1], classifier: "express", extension: "zip" }) },
	{ re: new RegExp(`^(forgebox|forgebox-light)-${VERSION}\\.zip$`), file: (m) => ({ version: m[2], classifier: m[1], extension: "zip" }) }
];

/**
 * The core build file a flat bucket-root name stands for; undefined for any other name
 * (checksums, poms, installers, names with a path, other case, ...). Exact, case-sensitive
 * match: the result always maps back to the same name with legacyCoreFileName.
 */
export function parseLegacyCoreFileName(name: string): CoreFile | undefined {
	if (name.includes("/")) return undefined;
	for (const { re, file } of FLAT_PATTERNS) {
		const m = name.match(re);
		if (m) return file(m);
	}
	return undefined;
}

/** Maven-layout path of a flat core file name, undefined when the name has no Maven twin */
export function mavenPathOfLegacyName(name: string): string | undefined {
	const file = parseLegacyCoreFileName(name);
	return file ? mavenCorePath(file) : undefined;
}

/**
 * The core build file of a Maven-layout path (org/lucee/lucee/<v>/lucee-<v>[-<classifier>].<ext>),
 * for the same file kinds parseLegacyCoreFileName knows; undefined otherwise.
 */
export function parseMavenCorePath(path: string): CoreFile | undefined {
	const m = path.match(new RegExp(`^${CORE_GROUP_PATH}/${VERSION}/lucee-${VERSION}(?:-(light|zero|express|forgebox|forgebox-light))?\\.(jar|war|lco|zip)$`));
	if (!m || m[1] !== m[2]) return undefined;
	const file: CoreFile = { version: m[1], classifier: m[3] ?? "", extension: m[4] };
	const legacy = legacyCoreFileName(file.version, file.classifier, file.extension);
	// only the combinations that exist as flat names (e.g. no lucee-<v>-light.war)
	return parseLegacyCoreFileName(legacy) ? file : undefined;
}
