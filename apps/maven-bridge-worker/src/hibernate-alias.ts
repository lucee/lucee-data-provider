// Lucee versions without a mapping from the old Hibernate bundle name request
// /hibernate/extension/<version>/extension-<version>.jar. Since Hibernate 5.6 that bundle is
// published as org.lucee.hibernate.extension (org.lucee:hibernate-extension on Maven Central).
import { USER_AGENT } from "./store";

export function hibernateAliasVersion(path: string): string | null {
	const parts = path.split("/");
	if (parts.length !== 5) return null;
	const [, group, artifact, version, file] = parts;
	if (group !== "hibernate" || artifact !== "extension") return null;
	// older versions (3.5, 5.4) keep their existing download path
	if (!/^(?:5\.6|7)\.[0-9]+(?:\.[0-9]+)*(?:-(?:RC|BETA|ALPHA|SNAPSHOT))?$/.test(version)) return null;
	return file === "extension-" + version + ".jar" ? version : null;
}

export async function hibernateAliasResponse(
	request: Request,
	version: string,
	local: (path: string) => Promise<Response>
): Promise<Response | null> {
	const method = request.method === "HEAD" ? "HEAD" : "GET";
	const headers = { "user-agent": USER_AGENT };

	const respond = async (res: Response): Promise<Response | null> => {
		if (res.status === 200) {
			const out = new Headers({
				"content-type": "application/java-archive",
				"cache-control": version.endsWith("-SNAPSHOT") ? "public, max-age=300" : "public, max-age=86400"
			});
			const length = res.headers.get("content-length");
			if (length !== null && !res.headers.has("content-encoding")) out.set("content-length", length);
			return new Response(method === "HEAD" ? null : res.body, { status: 200, headers: out });
		}
		if (res.body) await res.body.cancel();
		return null;
	};

	if (!version.endsWith("-SNAPSHOT")) {
		const central = "https://repo1.maven.org/maven2/org/lucee/hibernate-extension/" + version + "/hibernate-extension-" + version + ".jar";
		try {
			const found = await respond(await fetch(central, { method, headers }));
			if (found) return found;
		} catch (e) {
			console.warn("maven-bridge [hibernate.extension " + version + "] Maven Central failed", e);
		}
	}

	const candidates = [
		"/org/lucee/hibernate-extension/" + version + "/hibernate-extension-" + version + ".jar",
		"/org/lucee/org.lucee.hibernate.extension/" + version + "/org.lucee.hibernate.extension-" + version + ".jar"
	];
	for (const candidate of candidates) {
		let res = await local(candidate);
		if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
			const location = new URL(res.headers.get("location") as string, request.url).toString();
			if (res.body) await res.body.cancel();
			res = await fetch(location, { method, headers });
		}
		const found = await respond(res);
		if (found) return found;
	}
	return null;
}
