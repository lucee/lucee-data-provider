// Pure-JS ZIP/JAR rewriter and RFC-822 JAR manifest processor for Lucee 9 custom builds.
// Zero external dependencies; runs natively on Cloudflare Workers and Node 22+.
// Copies existing JAR entries without recompressing them, updates META-INF/MANIFEST.MF,
// strips any JAR signature files, and bundles selected .lex files under extensions/ + extensions/.index.

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8");

// ── IEEE 802.3 CRC32 ──────────────────────────────────────────────────

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
	let c = i;
	for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
	CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
	let c = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

// ── Streaming SHA-256 (FIPS 180-4, zero full-buffer copy) ─────────────

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

export class Sha256 {
	constructor() {
		this.h = new Uint32Array([
			0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
			0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
		]);
		this.buf = new Uint8Array(64);
		this.bufLen = 0;
		this.totalLen = 0;
		this.w = new Uint32Array(64);
	}

	update(data) {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		this.totalLen += bytes.length;
		let off = 0;
		if (this.bufLen > 0) {
			const take = Math.min(64 - this.bufLen, bytes.length);
			this.buf.set(bytes.subarray(0, take), this.bufLen);
			this.bufLen += take;
			off += take;
			if (this.bufLen === 64) {
				this._compress(this.buf, 0);
				this.bufLen = 0;
			}
		}
		while (off + 64 <= bytes.length) {
			this._compress(bytes, off);
			off += 64;
		}
		if (off < bytes.length) {
			this.buf.set(bytes.subarray(off), 0);
			this.bufLen = bytes.length - off;
		}
		return this;
	}

	_compress(chunk, off) {
		const w = this.w;
		for (let i = 0; i < 16; i++) {
			const j = off + i * 4;
			w[i] = ((chunk[j] << 24) | (chunk[j + 1] << 16) | (chunk[j + 2] << 8) | chunk[j + 3]) >>> 0;
		}
		for (let i = 16; i < 64; i++) {
			const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
			const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];
		let e = this.h[4], f = this.h[5], g = this.h[6], h = this.h[7];
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) >>> 0;
			h = g; g = f; f = e; e = (d + t1) >>> 0;
			d = c; c = b; b = a; a = (t1 + t2) >>> 0;
		}
		this.h[0] = (this.h[0] + a) >>> 0;
		this.h[1] = (this.h[1] + b) >>> 0;
		this.h[2] = (this.h[2] + c) >>> 0;
		this.h[3] = (this.h[3] + d) >>> 0;
		this.h[4] = (this.h[4] + e) >>> 0;
		this.h[5] = (this.h[5] + f) >>> 0;
		this.h[6] = (this.h[6] + g) >>> 0;
		this.h[7] = (this.h[7] + h) >>> 0;
	}

	hex() {
		const bitLenHi = Math.floor(this.totalLen / 0x20000000);
		const bitLenLo = (this.totalLen << 3) >>> 0;
		const padLen = ((this.bufLen < 56) ? (56 - this.bufLen) : (120 - this.bufLen)) + 8;
		const pad = new Uint8Array(padLen);
		pad[0] = 0x80;
		const dv = new DataView(pad.buffer);
		dv.setUint32(padLen - 8, bitLenHi, false);
		dv.setUint32(padLen - 4, bitLenLo, false);
		this.update(pad);
		let out = "";
		for (let i = 0; i < 8; i++) out += this.h[i].toString(16).padStart(8, "0");
		return out;
	}
}

// ── JAR Manifest (RFC-822 style, 72-byte UTF-8 line wrapping) ─────────

/**
 * Parse a JAR MANIFEST.MF into { main: Map<string, string>, rest: string }.
 * Unfolds continuation lines (CRLF + space or LF + space) and preserves insertion order.
 */
export function parseManifest(text) {
	const normalized = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const blankIdx = normalized.search(/\n\n+/);
	const mainBlock = blankIdx === -1 ? normalized : normalized.slice(0, blankIdx);
	const rest = blankIdx === -1 ? "" : normalized.slice(blankIdx).replace(/^\n+/, "");

	const unfolded = mainBlock.replace(/\n /g, "");
	const main = new Map();
	for (const line of unfolded.split("\n")) {
		if (!line) continue;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		if (name) main.set(name, value);
	}
	return { main, rest };
}

/**
 * Wrap a single "Name: value" header to <= 72 UTF-8 bytes per line (JAR Manifest spec).
 * Continuation lines begin with a single space and never split a multi-byte UTF-8 codepoint.
 */
export function wrapManifestLine(name, value) {
	const prefix = `${name}: `;
	const full = prefix + String(value ?? "");
	const bytes = UTF8_ENC.encode(full);
	if (bytes.length <= 72) return full;

	const lines = [];
	let pos = 0;
	let first = true;
	while (pos < bytes.length) {
		const limit = first ? 72 : 71;
		let end = Math.min(pos + limit, bytes.length);
		// Do not split in the middle of a UTF-8 continuation byte (10xxxxxx)
		while (end > pos && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
		const slice = UTF8_DEC.decode(bytes.subarray(pos, end));
		lines.push(first ? slice : " " + slice);
		pos = end;
		first = false;
	}
	return lines.join("\r\n");
}

/** Format { main, rest } back to a valid CRLF-terminated JAR MANIFEST.MF. */
export function formatManifest({ main, rest = "" }) {
	const lines = [];
	if (!main.has("Manifest-Version")) lines.push("Manifest-Version: 1.0");
	for (const [k, v] of main.entries()) {
		if (v === null || v === undefined) continue;
		lines.push(wrapManifestLine(k, v));
	}
	let out = lines.join("\r\n") + "\r\n\r\n";
	if (rest && rest.trim()) {
		out += rest.replace(/\n/g, "\r\n").replace(/(?:\r\n)+$/, "") + "\r\n\r\n";
	}
	return out;
}

/**
 * Update a Lucee 9 MANIFEST.MF for a custom build:
 * - sets Require-Extension to the selected Maven coordinates (or removes it when empty)
 * - sets Extensions-Config-Only: false when extensions are selected (so Lucee 9 installs Require-Extension by default)
 * - records Lucee-Custom-Recipe and Lucee-Custom-Permalink
 */
export function updateManifest(manifestText, {
	requireExtensions = [],
	extensionsConfigOnly = null,
	recipe = "",
	permalink = ""
} = {}) {
	const parsed = parseManifest(manifestText);
	const setOrDelete = (key, val) => {
		// Remove any case-variant of the header first
		for (const k of [...parsed.main.keys()]) {
			if (k.toLowerCase() === key.toLowerCase()) parsed.main.delete(k);
		}
		if (val !== null && val !== undefined && String(val).length > 0) {
			parsed.main.set(key, String(val));
		}
	};

	setOrDelete("Require-Extension", requireExtensions.length ? requireExtensions.join(",") : null);

	const effectiveConfigOnly = extensionsConfigOnly !== null
		? extensionsConfigOnly
		: (requireExtensions.length > 0 ? false : null);
	setOrDelete("Extensions-Config-Only", effectiveConfigOnly === null ? null : String(Boolean(effectiveConfigOnly)));

	setOrDelete("Lucee-Custom-Recipe", recipe || null);
	setOrDelete("Lucee-Custom-Permalink", permalink || null);

	return formatManifest(parsed);
}

// ── ZIP/JAR low-level parser & zero-recompression writer ──────────────

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIGNATURE_ENTRY = /^META-INF\/[^/]+\.(SF|RSA|DSA|EC)$/i;

/** Parse a ZIP/JAR buffer into an ordered list of raw entries without decompressing payloads. */
export function parseZip(buffer) {
	const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	if (buf.length < 22) throw new Error("Invalid ZIP/JAR: file too small");

	// Locate End of Central Directory (EOCD) scanning backwards
	const minOffset = Math.max(0, buf.length - 65557);
	let eocdOffset = -1;
	for (let i = buf.length - 22; i >= minOffset; i--) {
		if (dv.getUint32(i, true) === SIG_EOCD) {
			const commentLen = dv.getUint16(i + 20, true);
			if (i + 22 + commentLen === buf.length) {
				eocdOffset = i;
				break;
			}
		}
	}
	if (eocdOffset === -1) throw new Error("Invalid ZIP/JAR: EOCD signature not found");

	const entryCount = dv.getUint16(eocdOffset + 10, true);
	const cdSize = dv.getUint32(eocdOffset + 12, true);
	const cdOffset = dv.getUint32(eocdOffset + 16, true);
	if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported");
	}
	if (cdOffset + cdSize > eocdOffset) throw new Error("Invalid ZIP/JAR: central directory out of bounds");

	const entries = [];
	let pos = cdOffset;
	for (let i = 0; i < entryCount; i++) {
		if (pos + 46 > buf.length || dv.getUint32(pos, true) !== SIG_CDH) {
			throw new Error(`Invalid ZIP/JAR: bad central directory header at index ${i}`);
		}
		const versionMadeBy = dv.getUint16(pos + 4, true);
		const versionNeeded = dv.getUint16(pos + 6, true);
		const flags = dv.getUint16(pos + 8, true);
		const method = dv.getUint16(pos + 10, true);
		const modTime = dv.getUint16(pos + 12, true);
		const modDate = dv.getUint16(pos + 14, true);
		const crc = dv.getUint32(pos + 16, true);
		const compressedSize = dv.getUint32(pos + 20, true);
		const uncompressedSize = dv.getUint32(pos + 24, true);
		const nameLen = dv.getUint16(pos + 28, true);
		const extraLen = dv.getUint16(pos + 30, true);
		const commentLen = dv.getUint16(pos + 32, true);
		const internalAttrs = dv.getUint16(pos + 36, true);
		const externalAttrs = dv.getUint32(pos + 38, true);
		const localOffset = dv.getUint32(pos + 42, true);

		const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
		const name = UTF8_DEC.decode(nameBytes);
		pos += 46 + nameLen + extraLen + commentLen;

		if (localOffset + 30 > buf.length || dv.getUint32(localOffset, true) !== SIG_LFH) {
			throw new Error(`Invalid ZIP/JAR: bad local file header for ${name}`);
		}
		const lfhNameLen = dv.getUint16(localOffset + 26, true);
		const lfhExtraLen = dv.getUint16(localOffset + 28, true);
		const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
		const dataEnd = dataStart + compressedSize;
		if (dataEnd > buf.length) throw new Error(`Invalid ZIP/JAR: truncated data for ${name}`);

		entries.push({
			name,
			nameBytes,
			versionMadeBy,
			versionNeeded,
			flags,
			method,
			modTime,
			modDate,
			crc32: crc,
			compressedSize,
			uncompressedSize,
			internalAttrs,
			externalAttrs,
			data: buf.subarray(dataStart, dataEnd)
		});
	}
	return entries;
}

/** Inflate a single ZIP entry payload (STORE=0 or DEFLATE=8) using Web DecompressionStream. */
export async function readZipEntryBytes(entry) {
	if (entry.method === 0) return entry.data;
	if (entry.method !== 8) throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
	const ds = new DecompressionStream("deflate-raw");
	const writer = ds.writable.getWriter();
	const writePromise = writer.write(entry.data).then(() => writer.close());
	const chunks = [];
	const reader = ds.readable.getReader();
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	await writePromise;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function dosDateTime(date = new Date()) {
	const year = Math.max(1980, date.getUTCFullYear());
	const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
	const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
	return { modDate: dosDate & 0xffff, modTime: dosTime & 0xffff };
}

function makeStoredEntry(name, bytes, now) {
	const nameBytes = UTF8_ENC.encode(name);
	const data = bytes instanceof Uint8Array ? bytes : UTF8_ENC.encode(String(bytes));
	const isDir = name.endsWith("/");
	return {
		name,
		nameBytes,
		versionMadeBy: 20,
		versionNeeded: 20,
		flags: 0x0800, // UTF-8 filename flag
		method: 0,     // STORE (zero recompression)
		modTime: now.modTime,
		modDate: now.modDate,
		crc32: isDir ? 0 : crc32(data),
		compressedSize: data.byteLength,
		uncompressedSize: data.byteLength,
		internalAttrs: 0,
		externalAttrs: isDir ? 0x10 : 0,
		data
	};
}

/**
 * Storage filename used by Lucee 9 for bundled extensions inside extensions/.
 * Matches ExtensionProvider.getLocalLEXResource ("mvn_" + groupId + "_" + artifactId + "_" + version + ".lex").
 */
export function bundledLexFilename(groupId, artifactId, version) {
	return `mvn_${groupId}_${artifactId}_${version}.lex`;
}

/**
 * Build a custom Lucee 9 JAR from a base lucee.jar buffer and selected .lex files.
 * Returns { parts, totalBytes, sha256, manifestText, bundledFiles } without allocating
 * a second full copy of the JAR in memory.
 *
 * extensions: [{ groupId, artifactId, version, bytes: Uint8Array }]
 */
export async function buildCustomJar(baseJarBytes, {
	extensions = [],
	recipe = "",
	permalink = "",
	extensionsConfigOnly = null,
	nowDate = new Date()
} = {}) {
	const baseEntries = parseZip(baseJarBytes);
	const manifestEntry = baseEntries.find((e) => e.name === "META-INF/MANIFEST.MF");
	if (!manifestEntry) throw new Error("Base JAR is missing META-INF/MANIFEST.MF");

	const oldManifestText = UTF8_DEC.decode(await readZipEntryBytes(manifestEntry));
	const requireExtensions = extensions.map((e) => `${e.groupId}:${e.artifactId}:${e.version}`);
	const newManifestText = updateManifest(oldManifestText, {
		requireExtensions,
		extensionsConfigOnly,
		recipe,
		permalink
	});
	const newManifestBytes = UTF8_ENC.encode(newManifestText);
	const now = dosDateTime(nowDate);

	const outEntries = [];
	let hasMetaInfDir = false;
	let hasExtensionsDir = false;

	// Put META-INF/ and META-INF/MANIFEST.MF first (standard JAR convention)
	const existingMetaInf = baseEntries.find((e) => e.name === "META-INF/");
	if (existingMetaInf) {
		outEntries.push(existingMetaInf);
		hasMetaInfDir = true;
	} else {
		outEntries.push(makeStoredEntry("META-INF/", new Uint8Array(0), now));
		hasMetaInfDir = true;
	}
	outEntries.push(makeStoredEntry("META-INF/MANIFEST.MF", newManifestBytes, now));

	for (const entry of baseEntries) {
		if (entry.name === "META-INF/" && hasMetaInfDir) continue;
		if (entry.name === "META-INF/MANIFEST.MF") continue;
		// Strip any JAR signature files since MANIFEST.MF is modified
		if (SIGNATURE_ENTRY.test(entry.name)) continue;
		// Replace any pre-existing bundled extensions & index so output matches the recipe exactly
		if (entry.name === "extensions/.index" || (entry.name.startsWith("extensions/") && entry.name.endsWith(".lex"))) {
			continue;
		}
		if (entry.name === "extensions/") hasExtensionsDir = true;
		outEntries.push(entry);
	}

	const bundledFiles = [];
	if (extensions.length > 0) {
		if (!hasExtensionsDir) outEntries.push(makeStoredEntry("extensions/", new Uint8Array(0), now));
		for (const ext of extensions) {
			const fname = bundledLexFilename(ext.groupId, ext.artifactId, ext.version);
			bundledFiles.push(fname);
			outEntries.push(makeStoredEntry(`extensions/${fname}`, ext.bytes, now));
		}
		const indexContent = bundledFiles.join(";") + ";\n";
		outEntries.push(makeStoredEntry("extensions/.index", UTF8_ENC.encode(indexContent), now));
	}

	// Emit ZIP binary parts while computing SHA-256 on the fly
	const parts = [];
	const hasher = new Sha256();
	let offset = 0;

	const pushPart = (u8) => {
		if (!u8.byteLength) return;
		parts.push(u8);
		hasher.update(u8);
		offset += u8.byteLength;
	};

	const cdRecords = [];
	for (const e of outEntries) {
		const localOffset = offset;
		// Clear bit 3 (data descriptor) because exact crc32 & sizes are written in LFH
		const flags = e.flags & ~0x0008;
		const lfh = new Uint8Array(30 + e.nameBytes.length);
		const ldv = new DataView(lfh.buffer);
		ldv.setUint32(0, SIG_LFH, true);
		ldv.setUint16(4, e.versionNeeded || 20, true);
		ldv.setUint16(6, flags, true);
		ldv.setUint16(8, e.method, true);
		ldv.setUint16(10, e.modTime, true);
		ldv.setUint16(12, e.modDate, true);
		ldv.setUint32(14, e.crc32, true);
		ldv.setUint32(18, e.compressedSize, true);
		ldv.setUint32(22, e.uncompressedSize, true);
		ldv.setUint16(26, e.nameBytes.length, true);
		ldv.setUint16(28, 0, true); // extraLen = 0
		lfh.set(e.nameBytes, 30);

		pushPart(lfh);
		pushPart(e.data);

		const cd = new Uint8Array(46 + e.nameBytes.length);
		const cdv = new DataView(cd.buffer);
		cdv.setUint32(0, SIG_CDH, true);
		cdv.setUint16(4, e.versionMadeBy || 20, true);
		cdv.setUint16(6, e.versionNeeded || 20, true);
		cdv.setUint16(8, flags, true);
		cdv.setUint16(10, e.method, true);
		cdv.setUint16(12, e.modTime, true);
		cdv.setUint16(14, e.modDate, true);
		cdv.setUint32(16, e.crc32, true);
		cdv.setUint32(20, e.compressedSize, true);
		cdv.setUint32(24, e.uncompressedSize, true);
		cdv.setUint16(28, e.nameBytes.length, true);
		cdv.setUint16(30, 0, true); // extraLen
		cdv.setUint16(32, 0, true); // commentLen
		cdv.setUint16(34, 0, true); // diskStart
		cdv.setUint16(36, e.internalAttrs || 0, true);
		cdv.setUint32(38, e.externalAttrs || 0, true);
		cdv.setUint32(42, localOffset, true);
		cd.set(e.nameBytes, 46);
		cdRecords.push(cd);
	}

	const cdOffset = offset;
	let cdSize = 0;
	for (const cd of cdRecords) {
		pushPart(cd);
		cdSize += cd.byteLength;
	}

	const eocd = new Uint8Array(22);
	const edv = new DataView(eocd.buffer);
	edv.setUint32(0, SIG_EOCD, true);
	edv.setUint16(4, 0, true);
	edv.setUint16(6, 0, true);
	edv.setUint16(8, outEntries.length, true);
	edv.setUint16(10, outEntries.length, true);
	edv.setUint32(12, cdSize, true);
	edv.setUint32(16, cdOffset, true);
	edv.setUint16(20, 0, true);
	pushPart(eocd);

	return {
		parts,
		totalBytes: offset,
		sha256: hasher.hex(),
		manifestText: newManifestText,
		bundledFiles
	};
}

/** Stream an array of Uint8Array parts as a ReadableStream without concatenating them. */
export function partsToStream(parts) {
	let idx = 0;
	return new ReadableStream({
		pull(controller) {
			if (idx >= parts.length) {
				controller.close();
				return;
			}
			controller.enqueue(parts[idx++]);
		}
	});
}

/** Concatenate parts into one Uint8Array (for small buffers or tests). */
export function concatParts(parts, totalBytes) {
	const total = totalBytes ?? parts.reduce((s, p) => s + p.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.byteLength;
	}
	return out;
}

const MULTIPART_CHUNK = 8 * 1024 * 1024; // 8 MiB (>= R2's 5 MiB minimum part size)

/**
 * Upload chunked JAR parts to R2. Uses R2 multipart upload for files >= 8 MiB when available
 * so Workers memory stays bounded without concatenating the full JAR.
 */
export async function uploadPartsToR2(bucket, key, parts, totalBytes, httpMetadata = {}) {
	if (typeof bucket.createMultipartUpload === "function" && totalBytes >= MULTIPART_CHUNK) {
		const upload = await bucket.createMultipartUpload(key, { httpMetadata });
		const uploadedParts = [];
		let partNumber = 1;
		let pending = [];
		let pendingLen = 0;

		const flush = async () => {
			if (!pendingLen) return;
			const buf = concatParts(pending, pendingLen);
			pending = [];
			pendingLen = 0;
			const res = await upload.uploadPart(partNumber++, buf);
			uploadedParts.push(res);
		};

		try {
			for (const p of parts) {
				pending.push(p);
				pendingLen += p.byteLength;
				if (pendingLen >= MULTIPART_CHUNK) await flush();
			}
			await flush();
			await upload.complete(uploadedParts);
			return;
		} catch (err) {
			try { await upload.abort(); } catch { /* ignore */ }
			throw err;
		}
	}
	// Small file or mock R2 without createMultipartUpload
	await bucket.put(key, concatParts(parts, totalBytes), { httpMetadata });
}
