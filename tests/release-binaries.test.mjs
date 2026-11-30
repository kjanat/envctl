// @ts-check
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sbom = join(root, ".github", "sbom.mjs");
const names = execFileSync("make", ["--no-print-directory", "-s", "release-binaries"], { cwd: root, encoding: "utf8" })
	.trim().split(/\r?\n/);

test("the SBOM CLI rejects an invalid release binary inventory", async t => {
	const name = names[0];
	const cases = [
		{
			title: "missing binary",
			change: (/** @type {string} */ dist) => rmSync(join(dist, name)),
			diagnostic: (/** @type {string} */ dist) => `Missing release binaries in ${dist}: ${name}`,
		},
		{
			title: "unexpected binary",
			change: (/** @type {string} */ dist) => writeFileSync(join(dist, "envctl-linux-unexpected"), "extra"),
			diagnostic: (/** @type {string} */ dist) => `Unexpected release file in ${dist}: envctl-linux-unexpected`,
		},
		{
			title: "directory in place of a binary",
			change: (/** @type {string} */ dist) => {
				const path = join(dist, name);
				rmSync(path);
				mkdirSync(path);
			},
			diagnostic: (/** @type {string} */ dist) => `Release file in ${dist} is not a regular file: ${name}`,
		},
	];
	for (const { title, change, diagnostic } of cases) {
		await t.test(title, st => {
			const dist = mkdtempSync(join(tmpdir(), "envctl-release-binaries-"));
			st.after(() => rmSync(dist, { recursive: true, force: true }));
			for (const binary of names) writeFileSync(join(dist, binary), binary);
			change(dist);
			const result = spawnSync(process.execPath, [sbom, dist], {
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, VERSION: "v1.2.3" },
			});
			assert.equal(result.status, 1, result.stderr);
			assert.ok(result.stderr.includes(diagnostic(dist)), result.stderr);
		});
	}
});
