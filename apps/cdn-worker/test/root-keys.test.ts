import { describe, expect, it } from "vitest";
import { planFor } from "../src/keys";
import { ROOT_LISTING_KEY as WORKER_LISTING_KEY } from "../src/config";
// @ts-ignore plain JavaScript module of the copy script
import { ROOT_LISTING_KEY, categoryOf, planRootKey } from "../scripts/root-keys.mjs";

// keys of the bucket root and of express-templates/, one of each kind
const KEYS = [
	"5.0.0.120-BETA.lco",
	"6.2.0.321.lco",
	"6.2.0.321.lco.sha256",
	"lucee-6.2.0.321.jar",
	"lucee-light-6.2.0.321.jar",
	"lucee-zero-6.2.0.321.jar",
	"lucee-6.2.0.321.war",
	"lucee-express-6.2.0.321.zip",
	"forgebox-5.2.5.20.zip",
	"forgebox-6.2.0.321.zip",
	"forgebox-light-6.2.0.321.zip",
	"lucee-6.2.2.91-linux-x64-installer.run",
	"lucee-6.2.2.91-windows-x64-installer.exe",
	"lucee-light-7.1.4.1-SNAPSHOT.jar",
	"7.1.4.1-SNAPSHOT.lco",
	"lucee-7.1.4.1-SNAPSHOT.jar.sha256",
	"lucee-dependencies-5.3.2.zip",
	"lucee-7.1.2.184-RC.pom",
	"compress-extension-1.0.0.10-SNAPSHOT.lex",
	"express-templates/lucee-tomcat-9.0.98-template.zip",
	"robots.txt",
	"lucee.xml",
	"issues.json",
	"aaa1.txt"
];

describe("key plan of the root copy agrees with the worker", () => {
	it.each(KEYS)("%s", (key) => {
		const worker = planFor(key, "snapshots/");
		const copy = planRootKey(key, { snapshotPrefix: "snapshots/", snapshots: "expire" });
		expect(copy.skip).toBeUndefined();
		expect(copy.storable).toBe(worker.storable);
		if (worker.storable) {
			expect(copy.destKey).toBe(worker.writeKey);
			expect(copy.readKeys).toEqual(worker.readKeys);
		} else {
			// the worker reads unversioned names under their own key
			expect(copy.destKey).toBe(key);
			expect(copy.readKeys).toEqual([key]);
		}
		// with "keep" the copy goes to a key the worker reads too, outside the expiring prefix
		const kept = planRootKey(key, { snapshotPrefix: "snapshots/", snapshots: "keep" });
		expect(worker.storable ? worker.readKeys : [key]).toContain(kept.destKey);
		expect(kept.destKey.startsWith("snapshots/")).toBe(false);
	});

	it("leaves out folders, redirected and reserved keys, and SNAPSHOTs with snapshots=skip", () => {
		expect(planRootKey("express-templates/").skip).toBe("folder");
		expect(planRootKey("artifacts/x.png").skip).toBe("redirected");
		expect(planRootKey("_lucee-cdn/root-listing.xml").skip).toBe("reserved");
		expect(planRootKey("7.1.4.1-SNAPSHOT.lco", { snapshots: "skip" }).skip).toBe("snapshot");
	});

	it("writes the listing where the worker reads it", () => {
		expect(ROOT_LISTING_KEY).toBe(WORKER_LISTING_KEY);
	});

	it("categories of the report", () => {
		expect(categoryOf("lucee-light-6.2.0.321.jar")).toBe("light/zero jars");
		expect(categoryOf("6.2.0.321.lco.md5")).toBe("checksums");
		expect(categoryOf("express-templates/a.zip")).toBe("express-templates");
	});
});

describe("SNAPSHOT files", () => {
	it("are left out by default", () => {
		expect(planRootKey("lucee-light-7.1.4.1-SNAPSHOT.jar").skip).toBe("snapshot");
		expect(planRootKey("7.1.4.1-SNAPSHOT.lco", { snapshots: "expire" }).destKey).toBe("snapshots/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco");
		expect(planRootKey("6.2.0.321.lco").skip).toBeUndefined();
	});
});
