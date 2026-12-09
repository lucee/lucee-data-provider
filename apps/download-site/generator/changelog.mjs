// changelog/<minor>.json: the LDEV tickets that can appear in the changelog of any version of a minor.
// The page picks the tickets of one version with changelogFor() (same rule as Changelog.cfc).
import { http } from "./http.mjs";
import { minorOf, sortable, minorRange, SUPPRESS_MINORS } from "../public/js/lib.mjs";

export const JIRA_SEARCH = "https://luceeserver.atlassian.net/rest/api/3/search/jql";
export const JQL = "project=LDEV AND status in (Deployed, Done, QA, Resolved) AND fixVersion is not EMPTY ORDER BY key DESC";

/** every fixed ticket: [{ key, type, summary, fixVersions[] (4 part versions only) }] */
export async function fetchTickets({ maxPages = 100 } = {}) {
	const all = [];
	let token = "";
	for (let page = 0; page < maxPages; page++) {
		const body = { jql: JQL, fields: ["summary", "issuetype", "fixVersions"], maxResults: 100 };
		if (token) body.nextPageToken = token;
		const res = await http(JIRA_SEARCH, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/json" },
			body: JSON.stringify(body)
		});
		if (!res.ok) throw new Error(`Jira search HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
		const data = await res.json();
		for (const i of data.issues ?? []) {
			const fixVersions = (i.fields?.fixVersions ?? []).map((f) => f.name).filter((n) => sortable(n));
			if (!fixVersions.length) continue;
			all.push({ key: i.key, type: i.fields?.issuetype?.name ?? "", summary: i.fields?.summary ?? "", fixVersions });
		}
		token = data.nextPageToken ?? "";
		if (!token || data.isLast) break;
	}
	return all;
}

/** { minor: { minor, tickets[] } } for every minor that has a version in `versions` */
export function splitByMinor(versions, tickets) {
	const minors = [...new Set(versions.map(minorOf).filter((m) => m && !SUPPRESS_MINORS.includes(m)))];
	const out = {};
	for (const m of minors) {
		const range = minorRange(versions, m);
		if (!range) continue;
		const [lo, hi] = range;
		const list = tickets
			.filter((t) => t.fixVersions.some((n) => { const s = sortable(n); return s > lo && s <= hi; }))
			.map((t) => ({ key: t.key, type: t.type, summary: t.summary, fixVersions: t.fixVersions.filter((n) => { const s = sortable(n); return s > lo && s <= hi; }) }));
		list.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
		out[m] = { schema: 1, minor: m, tickets: list };
	}
	return out;
}
