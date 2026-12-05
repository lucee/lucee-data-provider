#!/usr/bin/env node
// Compares the answers of two hosts for the same paths (status, location, length, type, body hash).
//
//   node scripts/compare.mjs [--a https://cdn.lucee.org] [--b https://cdn-r2.lucee.org] [path ...]
//
// Bodies are downloaded and hashed (SHA-256) for 200 answers; pass --head to compare headers only.
import { createHash } from "node:crypto";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = args.indexOf(name);
	if (i < 0) return fallback;
	const [value] = args.splice(i, 2).slice(1);
	return value;
};
const headOnly = args.includes("--head") && args.splice(args.indexOf("--head"), 1);
const a = opt("--a", "https://cdn.lucee.org");
const b = opt("--b", "https://cdn-r2.lucee.org");
const paths = args.length
	? args
	: [
			"/lucee-light-6.2.0.321.jar",
			"/lucee-6.2.0.321.jar",
			"/lucee-zero-6.2.0.321.jar",
			"/6.2.0.321.lco",
			"/lucee-6.2.0.321.war",
			"/lucee-express-6.2.0.321.zip",
			"/lucee-express-5.3.9.141.zip",
			"/forgebox-6.2.0.321.zip",
			"/lucee-light-7.1.4.1-SNAPSHOT.jar",
			"/7.1.4.1-SNAPSHOT.lco.sha256",
			"/org/lucee/lucee/6.2.0.321/lucee-6.2.0.321-light.jar",
			"/org/lucee/lucee/5.0.0.252/lucee-5.0.0.252-light.jar",
			"/org/lucee/lucee/7.0.0.395/lucee-7.0.0.395-light.jar",
			"/org/lucee/lucee/8.0.0.310-RC/lucee-8.0.0.310-RC.jar",
			"/org/lucee/lucee/7.1.4.1-SNAPSHOT/lucee-7.1.4.1-SNAPSHOT.lco",
			"/org/lucee/lucee/maven-metadata.xml",
			"/artifacts/org-lucee-ajax-extension.png",
			"/lucee-6.2.2.91-linux-x64-installer.run",
			"/robots.txt",
			"/nope-1.2.3.4.jar"
		];

async function probe(host, path) {
	const res = await fetch(host + path, { method: headOnly ? "HEAD" : "GET", redirect: "manual" });
	let hash = "";
	if (!headOnly && res.status === 200) hash = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex").slice(0, 16);
	else await res.body?.cancel();
	return {
		status: res.status,
		location: res.headers.get("location") ?? "",
		length: res.headers.get("content-length") ?? "",
		type: res.headers.get("content-type") ?? "",
		hash
	};
}

let differences = 0;
for (const path of paths) {
	const [x, y] = await Promise.all([probe(a, path), probe(b, path)]);
	const fields = ["status", "location", "length", "type", "hash"].filter((f) => x[f] !== y[f]);
	if (fields.length) differences++;
	console.log(`${fields.length ? "DIFF" : "same"} ${path}${fields.map((f) => `\n     ${f}: ${x[f] || "-"} | ${y[f] || "-"}`).join("")}`);
}
console.log(`${paths.length} paths, ${differences} with differences`);
process.exitCode = differences ? 1 : 0;
