// @ts-check

/**
 * @typedef {object} Target
 * @property {"linux" | "freebsd" | "darwin" | "windows"} os
 * @property {"amd64" | "arm64"} arch
 */

/**
 * Throws unless the executable header matches the target. The release build
 * needs this because Windows ARM64 and Apple Silicon runners also run amd64
 * binaries (through emulation), so a mislabeled build would pass `--version`.
 *
 * @param {Buffer} bytes Executable contents.
 * @param {Target} target Platform the file is named for.
 * @returns {void}
 */
export function verifyArchitecture(bytes, { os, arch }) {
	const amd64 = arch === "amd64";
	let valid = false;
	if ((os === "linux" || os === "freebsd") && bytes.length >= 20) {
		// 64-bit little-endian ELF; FreeBSD also sets EI_OSABI to 9.
		valid = bytes.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
			&& (os !== "freebsd" || bytes[7] === 9)
			&& bytes.readUInt16LE(18) === (amd64 ? 0x3e : 0xb7);
	} else if (os === "darwin" && bytes.length >= 8) {
		// 64-bit Mach-O.
		valid = bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === (amd64 ? 0x01000007 : 0x0100000c);
	} else if (os === "windows" && bytes.length >= 64 && bytes.toString("ascii", 0, 2) === "MZ") {
		// PE header offset lives at 0x3c.
		const offset = bytes.readUInt32LE(60);
		valid = offset <= bytes.length - 6 && bytes.readUInt32LE(offset) === 0x4550
			&& bytes.readUInt16LE(offset + 4) === (amd64 ? 0x8664 : 0xaa64);
	}
	if (!valid) throw new Error(`Binary does not match ${os}-${arch}`);
}
