// Key plan of the bucket-root copy (scripts/copy-root-to-r2.mjs): the R2 key a file of the S3 bucket root
// (or of express-templates/) is copied to, and the R2 keys under which the CDN worker already finds it.
// Mirrors planFor() in src/keys.ts; test/root-keys.test.ts checks that both agree.
//
// Imported with explicit .ts extensions so it runs with "node --experimental-strip-types".
import { mavenPathOfLegacyName } from "../../maven-bridge-worker/src/core-file-names.ts";
import { DIVERGENT_FLAT_KEYS } from "../src/divergent-keys.ts";

/** R2 key of the copy of the bucket listing at "/" (ROOT_LISTING_KEY in src/config.ts) */
export const ROOT_LISTING_KEY = "_lucee-cdn/root-listing.xml";

const HAS_VERSION = /\d+\.\d+/;

/** isStorableFile() of the Maven bridge (src/r2.ts) */
export function isStorableFile(fileName) {
	const lower = fileName.toLowerCase();
	return !(lower.startsWith("maven-metadata") || lower.endsWith(".html"));
}

export function isSnapshot(key) {
	return key.toUpperCase().includes("SNAPSHOT");
}

/**
 * @param {string} key bucket key (root file or express-templates/...)
 * @param {{ snapshotPrefix?: string, snapshots?: "keep" | "expire" | "skip" }} [options]
 *   snapshots: "expire" (default) copies SNAPSHOT files below snapshotPrefix like a fill on miss, so the
 *   bucket's lifecycle rule expires them; "keep" copies them to their plain key, which the worker reads too
 *   and which never expires; "skip" leaves them out.
 * @returns {{ skip?: string, destKey: string, readKeys: string[], storable: boolean }}
 */
export function planRootKey(key, { snapshotPrefix = "snapshots/", snapshots = "expire" } = {}) {
	if (!key.length || key.endsWith("/")) return { skip: "folder", destKey: key, readKeys: [], storable: false };
	if (key.startsWith("artifacts/")) return { skip: "redirected", destKey: key, readKeys: [], storable: false };
	if (key.startsWith(snapshotPrefix) || key.startsWith("_lucee-cdn/")) return { skip: "reserved", destKey: key, readKeys: [], storable: false };
	const fileName = key.split("/").pop() ?? "";
	const storable = isStorableFile(fileName) && HAS_VERSION.test(fileName);
	// names without a version (robots.txt, ...): the worker reads them under their own key
	if (!storable) return { destKey: key, readKeys: [key], storable: false };
	const maven = DIVERGENT_FLAT_KEYS.has(key) ? undefined : mavenPathOfLegacyName(key);
	const target = maven ?? key;
	const snapshot = isSnapshot(key);
	if (snapshot && snapshots === "skip") return { skip: "snapshot", destKey: target, readKeys: [], storable: true };
	const writeKey = snapshot ? snapshotPrefix + target : target;
	const readKeys = [writeKey];
	if (writeKey !== target) readKeys.push(target);
	if (maven) readKeys.push(key);
	const destKey = snapshot && snapshots === "keep" ? target : writeKey;
	return { destKey, readKeys: [...new Set(readKeys)], storable: true };
}

/** report category of a root key */
export function categoryOf(key) {
	if (key.startsWith("express-templates/")) return "express-templates";
	const k = key.toLowerCase();
	if (/\.(md5|sha1|sha256|sha512)$/.test(k)) return "checksums";
	if (/^lucee-(light|zero)-.*\.jar$/.test(k)) return "light/zero jars";
	if (/^lucee-.*\.jar$/.test(k)) return "core jars";
	if (k.endsWith(".war")) return "war";
	if (k.startsWith("lucee-express-") && k.endsWith(".zip")) return "express zip";
	if (k.endsWith(".lco")) return "lco";
	if (/installer|\.exe$|\.run$|\.dmg$|\.pkg$/.test(k)) return "installers";
	if (k.startsWith("forgebox-")) return "forgebox zip";
	if (k.includes("dependencies") && k.endsWith(".zip")) return "dependencies zip";
	return "other";
}
