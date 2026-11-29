// @ts-check
import { setup } from "#action";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

/**
 * @typedef {object} Changes
 * @property {NodeJS.ProcessEnv} [env] Environment overrides.
 * @property {string} [latest] Tag `gh release view` reports.
 * @property {string} [reported] Output of the installed binary's `--version`.
 * @property {boolean} [attestationFails]
 */

/**
 * Builds an action environment and a fake `gh` that records every call.
 * @param {import("node:test").TestContext} t
 * @param {Changes} [changes]
 */
function fixture(t, changes = {}) {
	const root = mkdtempSync(join(tmpdir(), "envctl-action-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	/** @type {NodeJS.ProcessEnv} */
	const env = {
		RUNNER_TEMP: root,
		RUNNER_OS: "Linux",
		RUNNER_ARCH: "X64",
		GITHUB_OUTPUT: join(root, "output"),
		GITHUB_PATH: join(root, "path"),
		INPUT_TOKEN: "test-token",
		...changes.env,
	};
	/** @type {string[][]} */
	const calls = [];
	/** @type {import("#action").Run} */
	const run = (file, args, options) => {
		calls.push([file, ...args]);
		if (file !== "gh") return changes.reported ?? "v0.7.0\n";
		assert.equal(options.env?.GH_TOKEN, "test-token");
		if (args[1] === "view") return `${changes.latest ?? "v0.7.0"}\n`;
		if (args[1] === "download") writeFileSync(args[args.indexOf("--output") + 1], "binary");
		if (args[0] === "attestation" && changes.attestationFails) throw new Error("attestation failed");
		return "";
	};
	return { env, run, calls };
}

for (const [runnerOS, asset] of [["Linux", "envctl-linux-amd64"], ["Windows", "envctl-windows-amd64.exe"]]) {
	test(`installs the latest ${runnerOS} release after verifying provenance`, t => {
		const f = fixture(t, { env: { RUNNER_OS: runnerOS } });
		const { version, path } = setup(f.env, f.run);
		assert.equal(version, "v0.7.0");
		assert.ok(existsSync(path));
		assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [
			["gh", "release"],
			["gh", "release"],
			["gh", "attestation"],
			[path, "--version"],
		]);
		assert.equal(f.calls[1][f.calls[1].indexOf("--pattern") + 1], asset);
		assert.deepEqual(f.calls[2].slice(4), [
			"--repo",
			"kjanat/envctl",
			"--signer-workflow",
			"kjanat/envctl/.github/workflows/release.yml",
			"--source-ref",
			"refs/tags/v0.7.0",
		]);
		assert.equal(readFileSync(f.env.GITHUB_OUTPUT ?? "", "utf8"), `version=v0.7.0\npath=${path}\n`);
		assert.equal(readFileSync(f.env.GITHUB_PATH ?? "", "utf8"), `${dirname(path)}\n`);
	});
}

test("an exact version skips the latest-release lookup", t => {
	const f = fixture(t, { env: { INPUT_VERSION: "v0.7.0" } });
	setup(f.env, f.run);
	assert.deepEqual(f.calls[0].slice(0, 4), ["gh", "release", "download", "v0.7.0"]);
});

/** @type {[string, Changes, RegExp][]} */
const failures = [
	["a version that is not a tag", { env: { INPUT_VERSION: "--repo=attacker/repo" } }, /Not a release tag/],
	["a latest release that is not a tag", { latest: "--help" }, /Not a release tag/],
	["an unsupported runner", { env: { RUNNER_ARCH: "ARM" } }, /Unsupported runner/],
	["a missing runner variable", { env: { GITHUB_PATH: "" } }, /GITHUB_PATH is not set/],
	["failed provenance", { attestationFails: true }, /attestation failed/],
	["a binary reporting another version", { reported: "v0.6.1\n" }, /expected v0.7.0/],
];
for (const [name, changes, error] of failures) {
	test(`refuses ${name} without changing PATH`, t => {
		const f = fixture(t, changes);
		assert.throws(() => setup(f.env, f.run), error);
		if (!changes.reported) assert.ok(f.calls.every(([file]) => file === "gh"), "never runs an unverified binary");
		assert.ok(!existsSync(f.env.GITHUB_PATH || "/nonexistent"));
		assert.ok(!existsSync(f.env.GITHUB_OUTPUT || "/nonexistent"));
	});
}
