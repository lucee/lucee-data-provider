// lucli.json: sanitized copy of https://lucli.lucee.org/versions.json (Util.cfc fetchLucliVersions)
import { getJson } from "./http.mjs";
import { LUCLI_URL } from "../public/js/lib.mjs";

const isVersion = (v) => typeof v === "string" && v.length <= 64 && /^[0-9]+(\.[0-9]+){1,3}(-[A-Za-z0-9]+)?$/.test(v);
const isFile = (f) => typeof f === "string" && f.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f);

export function sanitizeLucli(raw) {
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.releases)) return null;
	const releases = [];
	for (const r of raw.releases) {
		if (!r || !isVersion(r.version)) continue;
		releases.push({ version: r.version, prerelease: !!r.prerelease, assets: (r.assets ?? []).filter(isFile) });
	}
	if (!releases.length) return null;
	let latestRelease = isVersion(raw.latestRelease) && releases.some((r) => r.version === raw.latestRelease) ? raw.latestRelease : "";
	if (!latestRelease) latestRelease = releases.find((r) => !r.prerelease)?.version ?? "";
	const snapshots = (raw.snapshots ?? []).filter((s) => s && isVersion(s.version)).map((s) => ({ version: s.version }));
	const latestSnapshot = isVersion(raw.latestSnapshot) ? raw.latestSnapshot : (snapshots[0]?.version ?? "");
	return { latestRelease, latestSnapshot, releases, snapshots };
}

export async function buildLucli({ now = new Date() } = {}) {
	const data = sanitizeLucli(await getJson(`${LUCLI_URL}versions.json`));
	if (!data) throw new Error("lucli versions.json missing or invalid");
	return { data: { schema: 1, ...data }, errors: [] };
}
