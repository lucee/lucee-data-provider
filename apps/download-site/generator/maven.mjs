// Minimal Maven metadata / pom parsing (regex based, the files are machine written).

const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function tags(xml, name) {
	const out = [];
	const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g");
	let m;
	while ((m = re.exec(xml))) out.push(unxml(m[1].trim()));
	return out;
}

function tag(xml, name) {
	return tags(xml, name)[0] ?? "";
}

/** <versions><version>… of an artifact maven-metadata.xml */
export function metadataVersions(xml) {
	if (!xml) return [];
	const block = tag(xml, "versions");
	return tags(block, "version").filter(Boolean);
}

/** <artifacts><artifact><artifactId>… of a group maven-metadata.xml (Lucee bridge format) */
export function groupArtifacts(xml) {
	if (!xml) return [];
	return tags(xml, "artifactId").filter(Boolean);
}

/** classifiers/extensions and date of a SNAPSHOT version maven-metadata.xml */
export function snapshotFiles(xml) {
	const files = [];
	for (const sv of tags(xml ?? "", "snapshotVersion")) {
		files.push({ classifier: tag(sv, "classifier"), extension: tag(sv, "extension"), value: tag(sv, "value"), updated: tag(sv, "updated") });
	}
	return { files, lastUpdated: tag(xml ?? "", "lastUpdated") };
}

/** name, description and <properties> of a pom */
export function pomInfo(xml) {
	if (!xml) return null;
	const noDeps = xml.replace(/<(dependencies|build|developers|licenses|scm|parent|distributionManagement|repositories)>[\s\S]*?<\/\1>/g, "");
	const props = {};
	const p = tag(noDeps, "properties");
	const re = /<([A-Za-z0-9_.-]+)>([\s\S]*?)<\/\1>/g;
	let m;
	while ((m = re.exec(p))) props[m[1]] = unxml(m[2].trim());
	return { name: tag(noDeps, "name"), description: tag(noDeps, "description"), properties: props };
}

/** metadata <lastUpdated> */
export function lastUpdated(xml) {
	return tag(xml ?? "", "lastUpdated");
}

/**
 * stamps of the files of a snapshot version metadata, by "<classifier>.<extension>"
 * (no classifier: ".<extension>"): value "8.0.1.165-20261209.014405-1" -> "20261209.014405-1"
 */
export function snapshotStamps(xml, base) {
	const out = {};
	for (const f of snapshotFiles(xml).files) {
		const stamp = f.value.startsWith(base + "-") ? f.value.slice(base.length + 1) : "";
		if (/^\d{8}\.\d{6}-\d+$/.test(stamp)) out[`${f.classifier}.${f.extension}`] = stamp;
	}
	return out;
}
