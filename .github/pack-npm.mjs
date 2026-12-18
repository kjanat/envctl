// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkReleaseBinaries, releaseBinaryNames } from "./release-binaries.mjs";
import { parseReleaseTag } from "./release-version.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const [, , tag, assets, destination] = process.argv;
if (!tag || !assets || !destination) {
	throw new Error("Usage: node .github/pack-npm.mjs <vX.Y.Z> <release-assets-dir> <tarball-output-dir>");
}
const version = parseReleaseTag(tag);
if (!version || version.build.length) throw new Error(`Invalid npm release tag: ${tag}`);

const expected = releaseBinaryNames();
checkReleaseBinaries(assets, expected);
const checksums = readFileSync(join(assets, "SHA256SUMS"), "utf8").trimEnd().split(/\r?\n/);
const actual = new Set(expected.map(name =>
	`${createHash("sha256").update(readFileSync(join(assets, name))).digest("hex")}  ${name}`
));
if (checksums.length !== expected.length || checksums.some(line => !actual.delete(line))) {
	throw new Error("SHA256SUMS does not match the release binaries");
}

const output = resolve(destination);
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), "envctl-npm-"));
try {
	const template = join(root, "distribution/npm");
	const manifest = JSON.parse(readFileSync(join(template, "package.json"), "utf8"));
	writeFileSync(join(stage, "package.json"), JSON.stringify({ ...manifest, version: tag.slice(1), private: false }, null, "\t") + "\n");
	copyFileSync(join(template, "envctl.mjs"), join(stage, "envctl.mjs"));
	chmodSync(join(stage, "envctl.mjs"), 0o755);
	copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
	copyFileSync(join(template, "README.md"), join(stage, "README.md"));
	const binaries = join(stage, "binaries");
	mkdirSync(binaries);
	copyFileSync(join(assets, "SHA256SUMS"), join(binaries, "SHA256SUMS"));
	for (const name of expected) {
		const dest = join(binaries, name);
		copyFileSync(join(assets, name), dest);
		chmodSync(dest, 0o755);
	}
	execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", output], { cwd: stage, stdio: "inherit" });
} finally {
	rmSync(stage, { recursive: true, force: true });
}
