import { describe, expect, it } from "vitest";
import {
	legacyCoreFileName,
	mavenCorePath,
	mavenPathOfLegacyName,
	parseLegacyCoreFileName,
	parseMavenCorePath
} from "../src/core-file-names";
import rootNames from "./fixtures/bucket-root-names.json";

// every flat core name kind with its Maven-layout twin, for each version form used in the bucket
const VERSIONS = ["6.2.0.321", "4.5.5.006", "5.0.0.120-BETA", "6.2.1.112-RC", "7.1.4.1-SNAPSHOT", "8.0.0.1-ALPHA"];
const KINDS: [(v: string) => string, (v: string) => string][] = [
	[(v) => `lucee-${v}.jar`, (v) => `org/lucee/lucee/${v}/lucee-${v}.jar`],
	[(v) => `lucee-light-${v}.jar`, (v) => `org/lucee/lucee/${v}/lucee-${v}-light.jar`],
	[(v) => `lucee-zero-${v}.jar`, (v) => `org/lucee/lucee/${v}/lucee-${v}-zero.jar`],
	[(v) => `${v}.lco`, (v) => `org/lucee/lucee/${v}/lucee-${v}.lco`],
	[(v) => `lucee-${v}.war`, (v) => `org/lucee/lucee/${v}/lucee-${v}.war`],
	[(v) => `lucee-express-${v}.zip`, (v) => `org/lucee/lucee/${v}/lucee-${v}-express.zip`],
	[(v) => `forgebox-${v}.zip`, (v) => `org/lucee/lucee/${v}/lucee-${v}-forgebox.zip`],
	[(v) => `forgebox-light-${v}.zip`, (v) => `org/lucee/lucee/${v}/lucee-${v}-forgebox-light.zip`]
];

describe("core file names: flat -> Maven layout", () => {
	for (const version of VERSIONS) {
		for (const [flat, maven] of KINDS) {
			it(`${flat(version)} -> ${maven(version)}`, () => {
				expect(mavenPathOfLegacyName(flat(version))).toBe(maven(version));
				// and back: the Maven path parses to the same file, whose legacy name is the flat name
				const file = parseMavenCorePath(maven(version))!;
				expect(file).toBeDefined();
				expect(mavenCorePath(file)).toBe(maven(version));
				expect(legacyCoreFileName(file.version, file.classifier, file.extension)).toBe(flat(version));
			});
		}
	}

	it.each([
		// checksum files name the file inside, so the two layouts differ
		"lucee-6.2.0.321.jar.sha256",
		"lucee-light-7.1.4.1-SNAPSHOT.jar.sha512",
		"6.2.0.321.lco.sha256",
		"lucee-6.2.0.321.jar.sha1",
		// no Maven twin in the bucket
		"lucee-6.2.0.321.pom",
		"lucee-dependencies-6.2.0.321.zip",
		"lucee-6.2.2.91-linux-x64-installer.run",
		"lucee-6.2.2.91-windows-x64-installer.exe",
		"lucee-6.2.1.112-RC-linux-aarch64-installer.run",
		"test-lucee-5.3.5.73-SNAPSHOT.jar",
		"compress-extension-1.0.0.10-SNAPSHOT.lex",
		"org.apache.commons.commons-codec-1.15.0.jar",
		"robots.txt",
		"lucee.xml",
		// combinations that do not exist as files
		"lucee-light-6.2.0.321.war",
		"lucee-zero-6.2.0.321.zip",
		"lucee-express-6.2.0.321.jar",
		"6.2.0.321.jar",
		"forgebox-6.2.0.321.jar",
		// not exactly a bucket name
		"Lucee-6.2.0.321.jar",
		"LUCEE-LIGHT-6.2.0.321.JAR",
		"lucee-6.2.0.jar",
		"lucee-6.2.0.321.jar ",
		"a/lucee-6.2.0.321.jar",
		"express-templates/lucee-tomcat-9.0.123-template.zip",
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.jar",
		""
	])("%s has no Maven-layout twin", (name) => {
		expect(parseLegacyCoreFileName(name)).toBeUndefined();
		expect(mavenPathOfLegacyName(name)).toBeUndefined();
	});

	it("maps every core name found in the bucket root, and round-trips it", () => {
		const mapped = (rootNames as string[]).filter((name) => parseLegacyCoreFileName(name));
		expect(mapped.length).toBeGreaterThan(80);
		for (const name of rootNames as string[]) {
			const file = parseLegacyCoreFileName(name);
			if (!file) continue;
			expect(legacyCoreFileName(file.version, file.classifier, file.extension), name).toBe(name);
			expect(parseMavenCorePath(mavenCorePath(file)), name).toEqual(file);
		}
	});

	it("leaves the other bucket root names alone", () => {
		const unmapped = (rootNames as string[]).filter((name) => !parseLegacyCoreFileName(name));
		for (const name of unmapped) {
			expect(/\.(sha256|sha512)$|installer|dependencies|\.pom$|\.lex$|\.txt$|\.json$|\.xml$|commons-codec|^test-/.test(name), name).toBe(true);
		}
	});
});

describe("core file names: Maven layout -> core file", () => {
	it.each([
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.322.jar",
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.pom",
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-javadoc.jar",
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.war",
		"org/lucee/lucee/6.2.0.321/lucee-6.2.0.321.jar.sha1",
		"org/lucee/lucee/6.2.0.321/maven-metadata.xml",
		"org/lucee/redis-extension/3.0.0.54/redis-extension-3.0.0.54.lex",
		"ORG/lucee/lucee/6.2.0.321/lucee-6.2.0.321.jar"
	])("%s is not a core build file", (path) => {
		expect(parseMavenCorePath(path)).toBeUndefined();
	});
});

describe("legacyCoreFileName keeps the bridge's general rule", () => {
	it.each([
		["6.2.0.321", "", "jar", "lucee-6.2.0.321.jar"],
		["6.2.0.321", "", "pom", "lucee-6.2.0.321.pom"],
		["6.2.0.321", "", "LCO", "6.2.0.321.lco"],
		["6.2.0.321", "javadoc", "jar", "lucee-javadoc-6.2.0.321.jar"],
		["6.2.0.321", "ForgeBox", "zip", "ForgeBox-6.2.0.321.zip"],
		["6.2.0.321", "light", "lco", "lucee-light-6.2.0.321.lco"]
	])("%s %s %s -> %s", (version, classifier, extension, expected) => {
		expect(legacyCoreFileName(version, classifier, extension)).toBe(expected);
	});
});
