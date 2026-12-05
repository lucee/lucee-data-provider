// The redirects of the legacy distribution, kept as they are:
//
// 1. /artifacts/<path>                       301 -> https://artifacts.lucee.org/<path>   (cache-control: max-age=31536000)
// 2. org/lucee/lucee/<v>/lucee-<v>[-light|-zero].jar, <v> not a SNAPSHOT:
//    - Lucee 7 and newer                     302 -> GitHub Release asset, tag = <v> without qualifier,
//                                                   asset = legacy flat name (lucee-light-<v>.jar, ...)
//    - older, when Maven Central has it      302 -> https://repo1.maven.org/maven2/<same path>
//    - older, not on Maven Central           served from the bucket
// 3. lucee-express-<v>.zip, when the GitHub Release <v> has that asset
//                                            302 -> GitHub Release asset (tag = full version)
// Redirects 2 and 3 carry cache-control: public, max-age=86400 and no body.
import { legacyCoreFileName, parseLegacyCoreFileName, parseMavenCorePath } from "../../maven-bridge-worker/src/core-file-names";
import type { CdnConfig } from "./config";

export const ARTIFACTS_REDIRECT_CACHE = "max-age=31536000";
export const FILE_REDIRECT_CACHE = "public, max-age=86400";

export type Rule =
	| { kind: "redirect"; status: 301 | 302; location: string; cacheControl: string }
	/** redirect to `location` only when that URL exists, otherwise serve the key */
	| { kind: "redirect-if-exists"; location: string; cacheControl: string }
	| { kind: "none" };

function majorOf(version: string): number {
	return Number(version.split(".")[0]);
}

/**
 * The redirect rule of a request path. `rawPath` is the path as sent (still URL-encoded,
 * no leading slash), `key` the decoded S3 key.
 */
export function ruleFor(config: CdnConfig, rawPath: string, key: string): Rule {
	if (rawPath.startsWith("artifacts/")) {
		return { kind: "redirect", status: 301, location: config.artifactsRedirectUrl + rawPath.slice("artifacts/".length), cacheControl: ARTIFACTS_REDIRECT_CACHE };
	}

	const maven = parseMavenCorePath(key);
	if (maven && maven.extension === "jar" && ["", "light", "zero"].includes(maven.classifier) && !maven.version.includes("SNAPSHOT")) {
		if (majorOf(maven.version) >= 7) {
			const tag = maven.version.split("-")[0];
			const asset = legacyCoreFileName(maven.version, maven.classifier, maven.extension);
			return { kind: "redirect", status: 302, location: `${config.githubReleasesUrl}${tag}/${asset}`, cacheControl: FILE_REDIRECT_CACHE };
		}
		return { kind: "redirect-if-exists", location: config.mavenCentralUrl + key, cacheControl: FILE_REDIRECT_CACHE };
	}

	const flat = parseLegacyCoreFileName(key);
	if (flat && flat.classifier === "express") {
		return { kind: "redirect-if-exists", location: `${config.githubReleasesUrl}${flat.version}/${key}`, cacheControl: FILE_REDIRECT_CACHE };
	}
	return { kind: "none" };
}
