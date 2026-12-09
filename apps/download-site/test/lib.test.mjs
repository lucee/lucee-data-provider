import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../public/js/lib.mjs";

test("versionType and minorOf", () => {
	assert.equal(L.versionType("7.1.2.195"), "release");
	assert.equal(L.versionType("7.1.3.1-RC"), "rc");
	assert.equal(L.versionType("8.0.1.165-SNAPSHOT"), "snapshot");
	assert.equal(L.versionType("5.0.0.62-BETA"), "beta");
	assert.equal(L.versionType("9.0.0.1510-ALPHA"), "alpha");
	assert.equal(L.minorOf("7.1.2.195"), "7.1");
	assert.equal(L.baseVersion("7.1.3.1-RC"), "7.1.3.1");
});

test("sortable mirrors Changelog.cfc toSortable", () => {
	assert.equal(L.sortable("7.1.2.195"), "07.001.002.0195.100");
	assert.equal(L.sortable("7.1.3.1-SNAPSHOT"), "07.001.003.0001.000");
	assert.equal(L.sortable("7.1.3.1-BETA"), "07.001.003.0001.050");
	assert.equal(L.sortable("7.1.3.1-RC"), "07.001.003.0001.075");
	assert.equal(L.sortable("Mail 1.1.0.28"), "");
	assert.equal(L.sortable("7.1"), "");
	assert.ok(L.compareFull("7.1.3.1", "7.1.3.1-RC") > 0);
	assert.ok(L.compareFull("7.1.3.1-RC", "7.1.3.1-SNAPSHOT") > 0);
	assert.ok(L.compareBase("7.10.0.1", "7.9.9.9") > 0);
});

const VERSIONS = [
	"9.0.0.1510-ALPHA", "8.0.1.165-SNAPSHOT", "8.0.0.310", "8.0.0.300-RC", "7.2.0.1-RC", "7.1.3.5-RC", "7.1.3.5-SNAPSHOT",
	"7.1.3.4-SNAPSHOT", "7.1.2.195", "7.1.2.195-RC", "7.1.2.195-SNAPSHOT", "7.1.2.190", "7.0.6.10", "6.2.4.24"
];

test("tracks: LTS 7.1, stable = newest other minor with a final, edge = minors with only RC/beta", () => {
	const t = L.tracks(VERSIONS.concat(["8.1.0.1-RC"]));
	assert.deepEqual(t.lts, { minor: "7.1", version: "7.1.2.195" });
	assert.deepEqual(t.stable, { minor: "8.0", version: "8.0.0.310" });
	assert.deepEqual(t.edge, [{ minor: "8.1", version: "8.1.0.1-RC" }]);
	// 7.2 is suppressed, 9.0 only has alphas
	assert.ok(!t.edge.some((e) => e.minor === "7.2" || e.minor === "9.0"));
});

test("versionGroups: filters of versions.cfm", () => {
	const all = L.versionGroups(VERSIONS, {});
	assert.equal(all.title, "All Releases");
	assert.deepEqual(all.groups.map((g) => g.minor), ["8.0", "7.1", "7.0", "6.2"]);
	// a RC with the same base as a final is dropped, snapshots hidden, alpha never listed
	assert.deepEqual(all.groups.find((g) => g.minor === "7.1").versions, ["7.1.3.5-RC", "7.1.2.195", "7.1.2.190"]);
	assert.deepEqual(all.groups.find((g) => g.minor === "8.0").versions, ["8.0.0.310", "8.0.0.300-RC"]);
	const snaps = L.versionGroups(VERSIONS, { type: "snapshot", minor: "7.1" });
	assert.equal(snaps.title, "All Snapshots");
	assert.deepEqual(snaps.groups[0].versions, ["7.1.3.5-SNAPSHOT", "7.1.3.4-SNAPSHOT"]);
	const major = L.versionGroups(VERSIONS, { track: "lts", minor: "7" });
	assert.equal(major.title, "Lucee 7 Releases");
	assert.deepEqual(major.groups.map((g) => [g.minor, g.kind]), [["7.1", "lts"], ["7.0", "history"]]);
	assert.equal(L.versionGroups(VERSIONS, { track: "stable" }).groups[0].minor, "8.0");
});

test("coreLinks: GitHub release files win over Maven, Maven host by m", () => {
	assert.deepEqual(L.coreLinks({ v: "7.1.2.195", g: ["jar", "lco"], x: ["jar", "light"], m: "central" }), {
		jar: "https://github.com/lucee/Lucee/releases/download/7.1.2.195/lucee-7.1.2.195.jar",
		light: "https://repo1.maven.org/maven2/org/lucee/lucee/7.1.2.195/lucee-7.1.2.195-light.jar",
		lco: "https://github.com/lucee/Lucee/releases/download/7.1.2.195/7.1.2.195.lco"
	});
	assert.deepEqual(L.coreLinks({ v: "8.0.1.165-SNAPSHOT", m: "sonatype", s: "20261209.014405-1", x: ["jar", "light", "lco"] }), {
		jar: "https://central.sonatype.com/repository/maven-snapshots/org/lucee/lucee/8.0.1.165-SNAPSHOT/lucee-8.0.1.165-20261209.014405-1.jar",
		light: "https://central.sonatype.com/repository/maven-snapshots/org/lucee/lucee/8.0.1.165-SNAPSHOT/lucee-8.0.1.165-20261209.014405-1-light.jar",
		lco: "https://central.sonatype.com/repository/maven-snapshots/org/lucee/lucee/8.0.1.165-SNAPSHOT/lucee-8.0.1.165-20261209.014405-1.lco"
	});
	// files of one snapshot with different stamps
	assert.equal(L.coreLinks({ v: "8.0.0.0-SNAPSHOT", m: "sonatype", s: { jar: "20261109.191433-31", zero: "20261108.101010-30" }, x: ["jar", "zero"] }).zero,
		"https://central.sonatype.com/repository/maven-snapshots/org/lucee/lucee/8.0.0.0-SNAPSHOT/lucee-8.0.0.0-20261108.101010-30-zero.jar");
	assert.equal(L.coreLinks({ v: "7.1.3.1-RC", g: ["express"], gt: "7.1.3.1-RC" }).express,
		"https://github.com/lucee/Lucee/releases/download/7.1.3.1-RC/lucee-express-7.1.3.1-RC.zip");
	assert.deepEqual(L.coreChecksums({ v: "7.1.2.195", g: ["jar"], h: ["jar"] }), {
		jar: "https://github.com/lucee/Lucee/releases/download/7.1.2.195/lucee-7.1.2.195.jar.sha256"
	});
	assert.equal(L.isGithubCoreVersion("7.0.6.10"), false);
	assert.equal(L.isGithubCoreVersion("7.1.0.1-RC"), true);
	assert.equal(L.isGithubCoreVersion("8.0.1.1-SNAPSHOT"), false);
});

test("changelog: range (previous final of the same minor, version]", () => {
	const tickets = [
		{ key: "LDEV-1", type: "Bug", summary: "a", fixVersions: ["7.1.2.191", "7.1.2.195"] },
		{ key: "LDEV-2", type: "Bug", summary: "b", fixVersions: ["7.1.2.150"] },
		{ key: "LDEV-3", type: "Improvement", summary: "c", fixVersions: ["7.1.3.4-SNAPSHOT"] },
		{ key: "LDEV-4", type: "Bug", summary: "d", fixVersions: ["7.1.3.2"] }
	];
	const cl = L.changelogFor(VERSIONS, tickets, "7.1.3.5-SNAPSHOT");
	assert.equal(cl.from, "7.1.2.195");
	assert.deepEqual(cl.tickets.map((t) => t.key), ["LDEV-3", "LDEV-4"]);
	const r = L.changelogFor(VERSIONS, tickets, "7.1.2.195");
	assert.equal(r.from, "7.1.2.190");
	assert.deepEqual(r.tickets.map((t) => [t.key, t.fixVersions]), [["LDEV-1", ["7.1.2.195", "7.1.2.191"]]]);
	assert.match(L.changelogMarkdown("7.1.2.195", r), /^## Lucee 7\.1\.2\.195 changelog\nChanges since 7\.1\.2\.190\./);
});

test("extensions helpers", () => {
	assert.equal(L.artifactDisplayName("aws-sm-extension"), "Aws Sm Extension");
	assert.equal(L.latestDisplayVersion(["2.0.0.1-SNAPSHOT", "1.0.0.5", "1.0.0.4"]), "1.0.0.5");
	assert.equal(L.latestDisplayVersion(["2.0.0.1-SNAPSHOT"]), "2.0.0.1-SNAPSHOT");
	assert.equal(L.extensionLexUrl("org.lucee", "redis-extension", { v: "4.2.0.6", m: "central" }),
		"https://repo1.maven.org/maven2/org/lucee/redis-extension/4.2.0.6/redis-extension-4.2.0.6.lex");
	assert.equal(L.extensionLexUrl("org.lucee", "s3-extension", { v: "2.2.0.10-SNAPSHOT", m: "sonatype", s: "20261130.141844-1" }),
		"https://central.sonatype.com/repository/maven-snapshots/org/lucee/s3-extension/2.2.0.10-SNAPSHOT/s3-extension-2.2.0.10-20261130.141844-1.lex");
	assert.equal(L.extensionFileUrl("org.lucee", "s3-extension", { v: "2.2.0.10-SNAPSHOT", m: "sonatype", s: "20261130.141844-1" }, "pom"),
		"https://central.sonatype.com/repository/maven-snapshots/org/lucee/s3-extension/2.2.0.10-SNAPSHOT/s3-extension-2.2.0.10-20261130.141844-1.pom");
	assert.equal(L.extensionLexUrl("org.lucee", "s3-extension", { v: "2.2.0.10-SNAPSHOT", m: "sonatype" }), "");
	assert.equal(L.extensionLexUrl("io.forgebox", "x-extension", { v: "1.0" }),
		"https://maven.lucee-services.com/io/forgebox/x-extension/1.0/x-extension-1.0.lex");
});

test("LuCLI links", () => {
	const rel = { version: "0.6.1", assets: ["lucli-0.6.1-linux", "lucli-0.6.1.exe", "lucli-0.6.1.bat", "RELEASE.md"] };
	assert.deepEqual(L.lucliLinks(rel).map((l) => l.key), ["linux", "windows", "notes"]);
	assert.equal(L.lucliHasDownloads({ version: "0.1.0", assets: ["RELEASE.md"] }), false);
	assert.equal(L.lucliSnapshotLinks()[0].url, "https://lucli.lucee.org/snapshots/latest/lucli-snapshot-macos");
	assert.match(L.lucliInstallCommands("0.6.1")[0].cmd, /LUCLI_VERSION=0\.6\.1 sh$/);
});

test("versionLinksHtml escapes and links the files directly", () => {
	const h = L.versionLinksHtml({ v: "6.2.4.24", m: "central", x: ["jar"], g: ["express"] });
	assert.match(h, /href="https:\/\/github\.com\/lucee\/Lucee\/releases\/download\/6\.2\.4\.24\/lucee-express-6\.2\.4\.24\.zip"/);
	assert.match(h, /href="https:\/\/repo1\.maven\.org\/maven2\/org\/lucee\/lucee\/6\.2\.4\.24\/lucee-6\.2\.4\.24\.jar"/);
	assert.match(h, /href="\/changelog\.cfm\?version=6\.2\.4\.24"/);
	assert.doesNotMatch(h, /download\.cfm/);
	const snap = L.versionLinksHtml({ v: "8.0.1.165-SNAPSHOT", m: "sonatype", s: "20261209.014405-1", x: ["jar"] });
	assert.match(snap, /href="https:\/\/central\.sonatype\.com\/repository\/maven-snapshots\/org\/lucee\/lucee\/8\.0\.1\.165-SNAPSHOT\/lucee-8\.0\.1\.165-20261209\.014405-1\.jar"/);
	assert.equal(L.esc(`<a href="x">'`), "&lt;a href=&quot;x&quot;&gt;&#39;");
});
