// @ts-check
import assert from "node:assert/strict";
import test from "node:test";
import { verifyArchitecture } from "../.github/architecture.mjs";

/**
 * Smallest header `verifyArchitecture` accepts for a platform.
 * @param {"linux" | "darwin" | "windows"} os
 * @param {"amd64" | "arm64"} arch
 */
function header(os, arch) {
	const bytes = Buffer.alloc(128);
	if (os === "linux") {
		Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(bytes);
		bytes.writeUInt16LE(arch === "amd64" ? 0x3e : 0xb7, 18);
	} else if (os === "darwin") {
		bytes.writeUInt32LE(0xfeedfacf);
		bytes.writeUInt32LE(arch === "amd64" ? 0x01000007 : 0x0100000c, 4);
	} else {
		bytes.write("MZ");
		bytes.writeUInt32LE(64, 60);
		bytes.writeUInt32LE(0x4550, 64);
		bytes.writeUInt16LE(arch === "amd64" ? 0x8664 : 0xaa64, 68);
	}
	return bytes;
}

for (const os of /** @type {const} */ (["linux", "darwin", "windows"])) {
	test(`${os} headers must match their architecture`, () => {
		assert.doesNotThrow(() => verifyArchitecture(header(os, "arm64"), { os, arch: "arm64" }));
		assert.throws(() => verifyArchitecture(header(os, "amd64"), { os, arch: "arm64" }), /does not match/);
	});
}

test("FreeBSD binaries need the FreeBSD ELF ABI", () => {
	const bytes = header("linux", "amd64");
	assert.throws(() => verifyArchitecture(bytes, { os: "freebsd", arch: "amd64" }), /does not match/);
	bytes[7] = 9;
	assert.doesNotThrow(() => verifyArchitecture(bytes, { os: "freebsd", arch: "amd64" }));
	assert.throws(() => verifyArchitecture(bytes.subarray(0, 19), { os: "freebsd", arch: "amd64" }), /does not match/);
});

test("malformed PE headers are rejected without reading outside the file", () => {
	const bytes = header("windows", "arm64");
	bytes.writeUInt32LE(0xffffffff, 60);
	assert.throws(() => verifyArchitecture(bytes, { os: "windows", arch: "arm64" }), /does not match/);
	assert.throws(() => verifyArchitecture(Buffer.alloc(0), { os: "windows", arch: "arm64" }), /does not match/);
});
