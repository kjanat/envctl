// @ts-check
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** @param {string} binary */
export function buildInfoName(binary) {
	return `build-info-${binary.replace(/\.exe$/, "")}.txt`;
}

export function releaseBinaryNames() {
	const root = fileURLToPath(new URL("../", import.meta.url));
	return execFileSync("make", ["--no-print-directory", "-s", "-C", root, "release-binaries"], { encoding: "utf8" })
		.trim().split(/\r?\n/);
}

/**
 * Check the release binaries and allow their build info and generated metadata.
 * @param {string} dist
 * @param {string[]} expected
 */
export function checkReleaseBinaries(dist, expected) {
	const remaining = new Set(expected);
	const metadata = new Set([...expected.map(buildInfoName), "SHA256SUMS", "envctl.spdx.json"]);
	for (const entry of readdirSync(dist, { withFileTypes: true })) {
		if (!remaining.delete(entry.name) && !metadata.has(entry.name)) {
			throw new Error(`Unexpected release file in ${dist}: ${entry.name}`);
		}
		if (!entry.isFile()) throw new Error(`Release file in ${dist} is not a regular file: ${entry.name}`);
	}
	if (remaining.size) throw new Error(`Missing release binaries in ${dist}: ${[...remaining].join(", ")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [, , dist, ...expected] = process.argv;
	checkReleaseBinaries(dist, expected);
}
