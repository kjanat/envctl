// @ts-check
import { setup } from "#action";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
 * @property {string} [built] What `make` writes as the executable; unset makes it fail.
 * @property {string} [archiveVersion] Contents of the source's `.archive-version`.
 */

/**
 * Builds an action environment, a fake download, and a fake runner that record every call.
 * @param {import("node:test").TestContext} t
 * @param {Changes} [changes]
 */
function fixture(t, changes = {}) {
	const root = mkdtempSync(join(tmpdir(), "envctl-action-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// The action's log lines include ::warning::, which Actions would show as
	// real annotations on the run that executes these tests.
	t.mock.method(console, "log", () => {});
	/** @type {NodeJS.ProcessEnv} */
	const env = {
		RUNNER_TEMP: root,
		RUNNER_OS: "Linux",
		RUNNER_ARCH: "X64",
		GITHUB_OUTPUT: join(root, "output"),
		GITHUB_PATH: join(root, "path"),
		GITHUB_ACTION_PATH: join(root, "source"),
		INPUT_VERSION: "latest",
		...changes.env,
	};
	const source = env.GITHUB_ACTION_PATH ?? "";
	mkdirSync(source);
	if (changes.archiveVersion) writeFileSync(join(source, ".archive-version"), changes.archiveVersion);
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
		if (file === "make") {
			if (changes.built === undefined) throw new Error("make: cc: No such file or directory\nmore");
			writeFileSync(join(source, args[3]), changes.built);
			return "";
		}
		return changes.reported ?? "v0.7.0\n";
	};
	return { env, get, run, calls, source };
}

for (const [runnerOS, asset] of [["Linux", "envctl-linux-amd64"], ["Windows", "envctl-windows-amd64.exe"]]) {
	test(`installs the latest ${runnerOS} release from download URLs only`, async t => {
		const f = fixture(t, { env: { RUNNER_OS: runnerOS } });
		const { version, path, sha256 } = await setup(f.env, f.run, f.get);
		assert.equal(version, "v0.7.0");
		assert.equal(sha256, digest);
		assert.equal(readFileSync(path, "utf8"), binary);
		assert.deepEqual(f.calls, [
			["GET", "https://github.com/kjanat/envctl/releases/latest/download/SHA256SUMS"],
			["GET", `https://github.com/kjanat/envctl/releases/latest/download/${asset}`],
			[path, "--version"],
		]);
		assert.equal(
			readFileSync(f.env.GITHUB_OUTPUT ?? "", "utf8"),
			`version=v0.7.0\npath=${path}\nsha256=${digest}\nsource=downloaded\n`,
		);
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

for (const [runnerOS, target] of [["Linux", "envctl"], ["Windows", "envctl.exe"]]) {
	test(`without a version, builds ${target} from the action's source on ${runnerOS}`, async t => {
		const built = "compiled";
		const f = fixture(t, { env: { INPUT_VERSION: "", RUNNER_OS: runnerOS }, built, reported: "v0.7.0-3-gabc1234\n" });
		const { version, path, sha256, source } = await setup(f.env, f.run, f.get);
		assert.equal(source, "built");
		assert.equal(version, "v0.7.0-3-gabc1234", "an untagged commit is fine to build");
		assert.equal(readFileSync(path, "utf8"), built);
		assert.equal(sha256, createHash("sha256").update(built).digest("hex"));
		assert.deepEqual(f.calls, [
			["make", "-s", "-C", f.source, target, "CFLAGS=-O2 -std=c11 -Isrc"],
			[path, "--version"],
		]);
		assert.match(readFileSync(f.env.GITHUB_OUTPUT ?? "", "utf8"), /\nsource=built\n$/);
	});
}

test("a failed build downloads the release the source is tagged as", async t => {
	const f = fixture(t, { env: { INPUT_VERSION: "" }, archiveVersion: "v0.7.0\n" });
	const { source } = await setup(f.env, f.run, f.get);
	assert.equal(source, "downloaded");
	assert.equal(f.calls[1][1], "https://github.com/kjanat/envctl/releases/download/v0.7.0/SHA256SUMS");
});

test("a failed build from a commit past a tag downloads the latest release", async t => {
	const f = fixture(t, { env: { INPUT_VERSION: "" }, archiveVersion: "v0.7.0-1-g781678c\n" });
	await setup(f.env, f.run, f.get);
	assert.equal(f.calls[1][1], "https://github.com/kjanat/envctl/releases/latest/download/SHA256SUMS");
});

test("a failed build from an untagged source downloads the latest release", async t => {
	const f = fixture(t, { env: { INPUT_VERSION: "" }, archiveVersion: "$Format:%(describe:tags)$\n" });
	await setup(f.env, f.run, f.get);
	assert.equal(f.calls[1][1], "https://github.com/kjanat/envctl/releases/latest/download/SHA256SUMS");
});

/**
 * Name, changes, expected error, and whether the binary must never have run:
 * a download that fails its checks is refused before it is executed.
 * @type {[string, Changes, RegExp, boolean][]}
 */
const failures = [
	[
		"a version that is not a tag",
		{ env: { INPUT_VERSION: "../../../other/repo" } },
		/must be empty, latest, or a release tag/,
		false,
	],
	["an unsupported runner", { env: { RUNNER_ARCH: "ARM" } }, /Unsupported runner/, false],
	["a missing runner variable", { env: { GITHUB_PATH: "" } }, /GITHUB_PATH is not set/, false],
	["a missing release asset", { status: 404 }, /HTTP 404/, true],
	[
		"a checksum mismatch",
		{ sums: `${"0".repeat(64)}  envctl-linux-amd64\n` },
		/got [\da-f]{64}, expected 0{64}$/,
		true,
	],
	[
		"an asset missing from SHA256SUMS",
		{ sums: `${digest}  envctl-linux-amd64.old\n` },
		/lists no envctl-linux-amd64$/,
		true,
	],
	[
		"a binary reporting another version",
		{ env: { INPUT_VERSION: "v0.7.0" }, reported: "v0.7.1" },
		/expected v0.7.0/,
		false,
	],
	["a binary reporting no tag", { reported: "envctl 0.7.0\n" }, /not a release tag/, false],
];
for (const [name, changes, error, unrun] of failures) {
	test(`refuses ${name} without changing PATH`, async t => {
		const f = fixture(t, changes);
		await assert.rejects(setup(f.env, f.run, f.get), error);
		if (unrun) assert.ok(f.calls.every(([file]) => file === "GET"), "never runs it");
		assert.ok(!existsSync(f.env.GITHUB_PATH || "/nonexistent"));
		assert.ok(!existsSync(f.env.GITHUB_OUTPUT || "/nonexistent"));
	});
}
