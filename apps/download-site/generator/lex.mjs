// Reads META-INF/MANIFEST.MF and META-INF/logo.png of a .lex (zip) over HTTP with range requests,
// without downloading the whole file. JavaScript port of apps/extension-worker/src/lex.ts.
import { USER_AGENT, stats } from "./http.mjs";

const TAIL = 65_557; // end of central directory record (22) + the longest comment (65535)

class RangeReader {
	constructor(url, timeoutMs, maxBytes) {
		this.url = url;
		this.maxBytes = maxBytes;
		this.signal = AbortSignal.timeout(timeoutMs);
		this.size = 0;
		this.whole = null;
	}

	async get(range) {
		stats.requests++;
		const headers = { "user-agent": USER_AGENT };
		if (range) headers.range = range;
		let res = await fetch(this.url, { headers, redirect: "follow", signal: this.signal });
		if (range && (res.status === 501 || res.status === 416)) {
			// no range support on this host: read the whole file (bounded by maxBytes)
			await res.body?.cancel();
			stats.requests++;
			res = await fetch(this.url, { headers: { "user-agent": USER_AGENT }, redirect: "follow", signal: this.signal });
		}
		if (res.status !== 200 && res.status !== 206) {
			await res.body?.cancel();
			throw new Error(`${this.url}: HTTP ${res.status}`);
		}
		return res;
	}

	async readWhole(res) {
		const length = Number(res.headers.get("content-length") ?? "0");
		if (length > this.maxBytes) {
			await res.body?.cancel();
			throw new Error(`${this.url}: no range support and larger than ${this.maxBytes} bytes`);
		}
		this.whole = new Uint8Array(await res.arrayBuffer());
		this.size = this.whole.length;
		return this.whole;
	}

	async tail() {
		const res = await this.get(`bytes=-${TAIL}`);
		if (res.status === 200) return { bytes: await this.readWhole(res), start: 0 };
		const total = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
		const bytes = new Uint8Array(await res.arrayBuffer());
		this.size = total ? Number(total[1]) : bytes.length;
		if (bytes.length >= this.size) this.whole = bytes;
		return { bytes, start: this.size - bytes.length };
	}

	async range(start, end) {
		end = Math.min(end, this.size - 1);
		if (this.whole) return this.whole.subarray(start, end + 1);
		const res = await this.get(`bytes=${start}-${end}`);
		if (res.status === 200) return (await this.readWhole(res)).subarray(start, end + 1);
		return new Uint8Array(await res.arrayBuffer());
	}
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

async function inflate(method, data) {
	if (method === 0) return data;
	if (method !== 8) throw new Error(`unsupported compression method ${method}`);
	const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function readCentralDirectory(cd) {
	const entries = [];
	const decoder = new TextDecoder();
	let o = 0;
	while (o + 46 <= cd.length && u32(cd, o) === 0x02014b50) {
		const method = u16(cd, o + 10);
		const compressedSize = u32(cd, o + 20);
		const nameLength = u16(cd, o + 28);
		const extraLength = u16(cd, o + 30);
		const commentLength = u16(cd, o + 32);
		const localOffset = u32(cd, o + 42);
		const name = decoder.decode(cd.subarray(o + 46, o + 46 + nameLength));
		entries.push({ name, method, compressedSize, localOffset });
		o += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

async function readEntry(reader, entry) {
	let chunk = await reader.range(entry.localOffset, entry.localOffset + 30 + 1024 + entry.compressedSize);
	if (u32(chunk, 0) !== 0x04034b50) throw new Error(`invalid local header of ${entry.name}`);
	const dataStart = 30 + u16(chunk, 26) + u16(chunk, 28);
	if (chunk.length < dataStart + entry.compressedSize) {
		chunk = await reader.range(entry.localOffset, entry.localOffset + dataStart + entry.compressedSize - 1);
	}
	return inflate(entry.method, chunk.subarray(dataStart, dataStart + entry.compressedSize));
}

/** main section of a manifest, continuation lines joined, values without surrounding quotes */
export function parseManifest(text) {
	const joined = [];
	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (line.startsWith(" ") && joined.length) joined[joined.length - 1] += line.substring(1);
		else if (line.trim() === "") { if (joined.length) break; }
		else joined.push(line);
	}
	const result = {};
	for (const line of joined) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		let value = line.substring(i + 1).trim();
		if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.substring(1, value.length - 1);
		result[line.substring(0, i).trim()] = value;
	}
	return result;
}

export function manifestValue(manifest, key) {
	const lower = key.toLowerCase();
	for (const k of Object.keys(manifest)) if (k.toLowerCase() === lower) return manifest[k];
	return "";
}

/** { manifest, logo: Uint8Array|null } of the .lex at url; withLogo false reads only the manifest */
export async function readLex(url, timeoutMs = 60_000, maxBytes = 64 * 1024 * 1024, { withLogo = true } = {}) {
	const reader = new RangeReader(url, timeoutMs, maxBytes);
	const { bytes: tail, start } = await reader.tail();
	let eocd = -1;
	for (let i = tail.length - 22; i >= 0; i--) {
		if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
	}
	if (eocd < 0) throw new Error(`${url}: not a zip file`);
	const cdSize = u32(tail, eocd + 12);
	const cdOffset = u32(tail, eocd + 16);
	if (cdOffset === 0xffffffff) throw new Error(`${url}: zip64 is not supported`);
	const cd = cdOffset >= start ? tail.subarray(cdOffset - start, cdOffset - start + cdSize) : await reader.range(cdOffset, cdOffset + cdSize - 1);
	const entries = readCentralDirectory(cd);
	const mf = entries.find((e) => e.name === "META-INF/MANIFEST.MF");
	const manifest = mf ? parseManifest(new TextDecoder().decode(await readEntry(reader, mf))) : {};
	const lg = withLogo ? entries.find((e) => e.name === "META-INF/logo.png") : undefined;
	const logo = lg ? await readEntry(reader, lg) : null;
	return { manifest, logo };
}
