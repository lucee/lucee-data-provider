// Removes index files that the current run no longer produces, e.g. the detail file of an extension
// that has no versions any more. Only keys under the prefixes of the index are considered, and only
// for parts that ran without a failure in this run.

// key -> part that writes it
const OWNED = [
	[/^core\.json$/, "core"],
	[/^(extensions\.json|extensions\/|logos\/)/, "extensions"],
	[/^lucli\.json$/, "lucli"],
	[/^changelog\//, "changelog"]
];

export function ownedPart(key) {
	for (const [re, part] of OWNED) if (re.test(key)) return part;
	return "";
}

/** logos still used by an extension whose metadata was reused (the logo bytes are not produced again) */
function referencedLogos(outputs) {
	const refs = new Set();
	for (const [key, o] of outputs) {
		if (!/^extensions\.json$|^extensions\//.test(key)) continue;
		try {
			const d = JSON.parse(o.body.toString("utf8"));
			for (const e of [d, ...(d.extensions ?? [])]) {
				const m = /^\/data\/(logos\/.+)$/.exec(e.image ?? "");
				if (m) refs.add(m[1]);
			}
		} catch { /* not json */ }
	}
	return refs;
}

/**
 * Returns { candidates, skipped, listed, apply, summary }.
 * candidates: keys to delete; skipped: parts whose cleanup is skipped and why.
 */
export async function planCleanup({ source, outputs, prevManifest, parts, status, errors }) {
	const known = new Set(Object.keys(prevManifest?.files ?? {}));
	let listed = false;
	// an http source (dry runs without secrets) cannot be listed: use the manifest only
	if (source?.list && source.name !== "http") {
		try {
			for (const k of await source.list()) known.add(k);
			listed = true;
		} catch (e) {
			errors.push("cleanup: cannot list the previous files: " + e.message);
		}
	}
	const keep = new Set([...outputs.keys(), ...referencedLogos(outputs)]);
	const skipped = {};
	const candidates = [];
	for (const key of [...known].sort()) {
		const part = ownedPart(key);
		if (!part || keep.has(key)) continue;
		if (!parts.includes(part)) { skipped[part] = "part not generated in this run"; continue; }
		if (status.parts[part]?.failed) { skipped[part] = "part failed: " + status.parts[part].failed; continue; }
		candidates.push(key);
	}
	return {
		candidates, skipped, listed,
		summary(dryRun) {
			return { [dryRun ? "wouldDelete" : "deleted"]: candidates, skipped, listedBucket: listed };
		},
		async apply({ target, source: src, dryRun, manifest, log }) {
			if (!candidates.length) {
				if (Object.keys(skipped).length) log(`cleanup: skipped for ${Object.keys(skipped).join(", ")}`);
				return;
			}
			if (dryRun) {
				log(`cleanup (dry run): would delete ${candidates.length} file(s):`);
				for (const k of candidates) log("  " + k);
				return;
			}
			// the bucket itself when the previous files were read from it, else the target
			const store = src?.name === "r2" ? src : target;
			for (const k of candidates) {
				try {
					await store.delete(k);
					delete manifest.files[k];
					log(`cleanup: deleted ${k}`);
				} catch (e) {
					errors.push(`cleanup: delete ${k}: ${e.message}`);
				}
			}
		}
	};
}
