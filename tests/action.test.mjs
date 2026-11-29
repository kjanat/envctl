// @ts-check
import { setup } from "#action";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const binary = "binary";
const digest = createHash("sha256").update(binary).digest("hex");
const sums = [
	`${"0".repeat(64)}  envctl-linux-arm64`,
	`${digest}  envctl-linux-amd64`,
	`${digest}  envctl-windows-amd64.exe`,
].join("\n");

/**
 * @typedef {object} Changes
 * @property {NodeJS.ProcessEnv} [env] Environment overrides.
 * @property {number} [status] HTTP status of every download.
 * @property {string} [sums] `SHA256SUMS` contents.
 * @property {string} [reported] Output of the installed binary's `--version`.
 */

/**
 * Builds an action environment, a fake download, and a fake runner that record every call.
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
		...changes.env,
	};
	/** @type {string[][]} */
	const calls = [];
	/** @type {typeof fetch} */
	const get = async input => {
		const url = String(input);
		calls.push(["GET", url]);
		return new Response(url.endsWith("/SHA256SUMS") ? changes.sums ?? sums : binary, { status: changes.status ?? 200 });
	};
	/** @type {import("#action").Run} */
	const run = (file, args) => {
		calls.push([file, ...args]);
		return changes.reported ?? "v0.7.0\n";
	};
	return { env, get, run, calls };
}

for (const [runnerOS, asset] of [["Linux", "envctl-linux-amd64"], ["Windows", "envctl-windows-amd64.exe"]]) {
	test(`installs the latest ${runnerOS} release from download URLs only`, async t => {
		const f = fixture(t, { env: { RUNNER_OS: runnerOS } });
		const { version, path } = await setup(f.env, f.run, f.get);
		assert.equal(version, "v0.7.0");
		assert.equal(readFileSync(path, "utf8"), binary);
		assert.deepEqual(f.calls, [
			["GET", "https://github.com/kjanat/envctl/releases/latest/download/SHA256SUMS"],
			["GET", `https://github.com/kjanat/envctl/releases/latest/download/${asset}`],
			[path, "--version"],
		]);
		assert.equal(readFileSync(f.env.GITHUB_OUTPUT ?? "", "utf8"), `version=v0.7.0\npath=${path}\n`);
		assert.equal(readFileSync(f.env.GITHUB_PATH ?? "", "utf8"), `${dirname(path)}\n`);
	});
}

test("an exact version downloads that tag", async t => {
	const f = fixture(t, { env: { INPUT_VERSION: "v0.7.0" } });
	await setup(f.env, f.run, f.get);
	assert.equal(f.calls[1][1], "https://github.com/kjanat/envctl/releases/download/v0.7.0/envctl-linux-amd64");
});

test("binary-mode SHA256SUMS lines are accepted", async t => {
	const f = fixture(t, { sums: `${digest} *envctl-linux-amd64\r\n` });
	assert.equal((await setup(f.env, f.run, f.get)).version, "v0.7.0");
});

/** @type {[string, Changes, RegExp][]} */
const failures = [
	["a version that is not a tag", { env: { INPUT_VERSION: "../../../other/repo" } }, /must be latest or a release tag/],
	["an unsupported runner", { env: { RUNNER_ARCH: "ARM" } }, /Unsupported runner/],
	["a missing runner variable", { env: { GITHUB_PATH: "" } }, /GITHUB_PATH is not set/],
	["a missing release asset", { status: 404 }, /HTTP 404/],
	["a checksum mismatch", { sums: `${"0".repeat(64)}  envctl-linux-amd64\n` }, /does not match SHA256SUMS/],
	["an asset missing from SHA256SUMS", { sums: `${digest}  envctl-linux-amd64.old\n` }, /does not match SHA256SUMS/],
	["a binary reporting another version", { env: { INPUT_VERSION: "v0.7.0" }, reported: "v0.7.1" }, /expected v0.7.0/],
	["a binary reporting no tag", { reported: "envctl 0.7.0\n" }, /not a release tag/],
];
for (const [name, changes, error] of failures) {
	test(`refuses ${name} without changing PATH`, async t => {
		const f = fixture(t, changes);
		await assert.rejects(setup(f.env, f.run, f.get), error);
		if (/SHA256SUMS/.test(String(error))) assert.ok(f.calls.every(([file]) => file === "GET"), "never runs it");
		assert.ok(!existsSync(f.env.GITHUB_PATH || "/nonexistent"));
		assert.ok(!existsSync(f.env.GITHUB_OUTPUT || "/nonexistent"));
	});
}
