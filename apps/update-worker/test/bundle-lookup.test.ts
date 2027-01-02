import { describe, expect, it } from "vitest";
import { compileBundleIndex, lookupBundle, renameBundleName } from "../src/bundle-index";
import { SAMPLE_INDEX } from "./helpers";

describe("bundle lookup rules (FORMAT.md)", () => {
	const index = compileBundleIndex(SAMPLE_INDEX);

	it("matches bundle names case-insensitively and versions case-sensitively", () => {
		const hit = lookupBundle(index, "REDIS.EXTENSION", "3.0.0.46");
		expect(hit.kind).toBe("resolved");
		if (hit.kind === "resolved") {
			expect(hit.url).toBe("https://maven.lucee-services.com/org/lucee/redis.extension/3.0.0.46/redis.extension-3.0.0.46.jar");
		}

		// Version case is significant
		const wrongCase = lookupBundle(index, "lucee.image.extension", "1.0.0.47-snapshot");
		expect(wrongCase.kind).toBe("unknown");
	});

	it("matches 'latest' case-insensitively", () => {
		for (const v of ["latest", "Latest", "LATEST"]) {
			const hit = lookupBundle(index, "bcprov", v);
			expect(hit.kind).toBe("resolved");
			if (hit.kind === "resolved") {
				expect(hit.isLatest).toBe(true);
				expect(hit.url).toContain("bcprov-jdk18on-1.87.jar");
			}
		}
	});

	it("resolves Central-all entries (Central-identical 404s redirected to Maven Central)", () => {
		const hit = lookupBundle(index, "com.mysql.cj", "8.0.9");
		expect(hit.kind).toBe("resolved");
		if (hit.kind === "resolved") {
			expect(hit.url).toBe("https://repo1.maven.org/maven2/mysql/mysql-connector-java/8.0.9-rc/mysql-connector-java-8.0.9-rc.jar");
		}
	});

	it("applies aliases when exact match is absent", () => {
		const jtds = lookupBundle(index, "net.sourceforge.jtds", "1.2.8");
		expect(jtds.kind).toBe("resolved");
		if (jtds.kind === "resolved") {
			expect(jtds.matchedName).toBe("jtds");
		}

		const img = lookupBundle(index, "image.extension", "2.0.0.33");
		expect(img.kind).toBe("resolved");
		if (img.kind === "resolved") {
			expect(img.matchedName).toBe("org.lucee.image.extension");
		}
	});

	it("applies the Hibernate aliases in both directions and keeps exact matches", () => {
		const renamed = lookupBundle(index, "hibernate.extension", "5.6.15.24");
		expect(renamed.kind).toBe("resolved");
		if (renamed.kind === "resolved") {
			expect(renamed.matchedName).toBe("org.lucee.hibernate.extension");
			expect(renamed.url).toBe("https://repo1.maven.org/maven2/org/lucee/hibernate-extension/5.6.15.24/hibernate-extension-5.6.15.24.jar");
		}

		const legacy = lookupBundle(index, "org.lucee.hibernate.extension", "3.5.5.89");
		expect(legacy.kind).toBe("resolved");
		if (legacy.kind === "resolved") expect(legacy.matchedName).toBe("hibernate.extension");

		const exact = lookupBundle(index, "hibernate.extension", "3.5.5.89");
		expect(exact.kind).toBe("resolved");
		if (exact.kind === "resolved") expect(exact.matchedName).toBe("hibernate.extension");
	});

	it("applies rename (- <-> .) and does NOT re-apply aliases after rename", () => {
		expect(renameBundleName("lucee-image-extension")).toBe("lucee.image.extension");
		expect(renameBundleName("lucee.image.extension")).toBe("lucee-image-extension");
		expect(renameBundleName("bcprov")).toBeNull();

		// lucee-image-extension -> lucee.image.extension (resolved)
		const renamed = lookupBundle(index, "lucee-image-extension", "1.0.0.47-SNAPSHOT");
		expect(renamed.kind).toBe("resolved");
		if (renamed.kind === "resolved") {
			expect(renamed.matchedName).toBe("lucee.image.extension");
		}

		// net-sourceforge-jtds -> net.sourceforge.jtds, which does NOT chain into alias 'jtds'
		const noAliasAfterRename = lookupBundle(index, "net-sourceforge-jtds", "1.2.8");
		expect(noAliasAfterRename.kind).toBe("unknown");

		// net-sourceforge-jtds/1.3.1 -> net.sourceforge.jtds/1.3.1 in notFound
		const renamedNotFound = lookupBundle(index, "net-sourceforge-jtds", "1.3.1");
		expect(renamedNotFound.kind).toBe("not-found");
	});

	it("distinguishes pending-upload, known not-found, and unknown", () => {
		expect(lookupBundle(index, "argon2.extension", "1.0.0.5").kind).toBe("pending-upload");
		expect(lookupBundle(index, "redis.extension", "3.0.0.51-mc2").kind).toBe("not-found");
		expect(lookupBundle(index, "totally.unknown.bundle", "9.9.9").kind).toBe("unknown");
	});
});
