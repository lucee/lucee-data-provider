#!/usr/bin/env node
// Local preview without Cloudflare: serves public/ like Workers static assets, /data/* from a folder
// (default ../out, written by `node generator/generate.mjs`) and everything else through src/worker.mjs.
//   node scripts/dev-server.mjs [dataDir] [port]
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import worker from "../src/worker.mjs";

const ROOT = resolve(new URL("../public", import.meta.url).pathname);
const DATA = resolve(process.argv[2] ?? "out");
const PORT = Number(process.argv[3] ?? 8787);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

async function file(root, p) {
	const full = resolve(join(root, p));
	if (!full.startsWith(root)) return null;
	try { if ((await stat(full)).isFile()) return { body: await readFile(full), type: TYPES[extname(full)] ?? "application/octet-stream" }; } catch {}
	return null;
}

/** Workers static assets with html_handling = "auto-trailing-slash" (enough for this site) */
async function asset(pathname) {
	if (pathname.endsWith("/")) return file(ROOT, pathname + "index.html");
	if (pathname.endsWith(".html")) return null; // the real asset handler redirects these to the extensionless path
	return (await file(ROOT, pathname)) ?? (extname(pathname) ? null : file(ROOT, pathname + ".html"));
}

const env = {
	ASSETS: { fetch: async (req) => { const f = await asset(new URL(req.url).pathname); return f ? new Response(f.body, { headers: { "content-type": f.type } }) : new Response("Not Found", { status: 404 }); } },
	DATA: {
		get: async (key) => {
			const f = await file(DATA, key);
			if (!f) return null;
			return {
				body: f.body, httpEtag: `"${f.body.length}"`,
				json: async () => JSON.parse(f.body.toString("utf8")),
				writeHttpMetadata: (h) => h.set("content-type", f.type)
			};
		}
	}
};

createServer(async (req, res) => {
	const url = new URL(req.url, `http://localhost:${PORT}`);
	let r;
	const f = await asset(url.pathname);
	if (f && !url.pathname.startsWith("/data/")) r = new Response(f.body, { headers: { "content-type": f.type } });
	else r = await worker.fetch(new Request(url, { method: req.method, headers: req.headers }), env);
	res.writeHead(r.status, Object.fromEntries(r.headers));
	res.end(Buffer.from(await r.arrayBuffer()));
}).listen(PORT, () => console.log(`http://localhost:${PORT}/  (data: ${DATA})`));
