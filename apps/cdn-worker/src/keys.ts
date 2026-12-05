// Where a requested bucket key lives in the R2 bucket shared with the Maven bridge.
import { mavenPathOfLegacyName } from "../../maven-bridge-worker/src/core-file-names";
import { isStorableFile } from "../../maven-bridge-worker/src/r2";
import { DIVERGENT_FLAT_KEYS } from "./divergent-keys";

export interface KeyPlan {
	/** the key in the S3 bucket (and on the HTTP upstream) */
	sourceKey: string;
	/** false: the file can change (metadata, robots.txt, ...) and is passed through, never stored */
	storable: boolean;
	/** R2 keys looked up, in order */
	readKeys: string[];
	/** R2 key a miss is stored under */
	writeKey: string;
	/** a flat core name served from its Maven-layout object */
	sharedWithMaven: boolean;
}

const HAS_VERSION = /\d+\.\d+/;

function isSnapshot(key: string): boolean {
	return key.toUpperCase().includes("SNAPSHOT");
}

/**
 * Key plan of a decoded bucket key:
 * - flat core names (lucee-light-<v>.jar, <v>.lco, ...) share the Maven-layout object the bridge
 *   uses (org/lucee/lucee/<v>/lucee-<v>-light.jar), unless the bucket holds different bytes under
 *   the two names (DIVERGENT_FLAT_KEYS);
 * - every other file is stored once under its own key;
 * - SNAPSHOT files are stored below the SNAPSHOT prefix, like the bridge does, so the bucket's
 *   lifecycle rule expires them;
 * - files that can change (maven-metadata*, *.html, names without a version, "directories") are never stored.
 */
export function planFor(key: string, snapshotPrefix: string): KeyPlan {
	const fileName = key.split("/").pop() ?? "";
	const storable = fileName.length > 0 && isStorableFile(fileName) && HAS_VERSION.test(fileName);
	const maven = DIVERGENT_FLAT_KEYS.has(key) ? undefined : mavenPathOfLegacyName(key);
	const target = maven ?? key;
	if (!storable) return { sourceKey: key, storable: false, readKeys: [], writeKey: key, sharedWithMaven: false };

	const snapshot = isSnapshot(key);
	const writeKey = snapshot ? snapshotPrefix + target : target;
	const readKeys = [writeKey];
	// bulk copies keep the plain key of SNAPSHOT files too
	if (writeKey !== target) readKeys.push(target);
	// a flat copy stored before (bulk copy of the bucket root)
	if (maven) readKeys.push(key);
	return { sourceKey: key, storable: true, readKeys: [...new Set(readKeys)], writeKey, sharedWithMaven: maven !== undefined };
}
