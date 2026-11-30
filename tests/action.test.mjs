// @ts-check
import { setup } from "#action";
import { compareReleaseVersions, parseReleaseTag } from "#github/release-version.mjs";
import { spdxDocument } from "#github/sbom.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
 * @property {Record<string, number>} [releaseStatuses] HTTP status overrides keyed by release tag.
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
		const tag = /\/releases\/download\/([^/]+)/.exec(url)?.[1] ?? "";
		const status = changes.releaseStatuses?.[tag] ?? changes.status ?? 200;
		return new Response(url.endsWith("/SHA256SUMS") ? changes.sums ?? sums : binary, { status });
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
	const version = "v0.7.0-1-g781678c";
	const f = fixture(t, {
		env: { INPUT_VERSION: "" },
		archiveVersion: `${version}\n`,
		releaseStatuses: { [version]: 404 },
	});
	await setup(f.env, f.run, f.get);
	assert.ok(f.calls[1][1].endsWith(`/download/${version}/SHA256SUMS`));
	assert.ok(f.calls[2][1].endsWith("/latest/download/SHA256SUMS"));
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

const imageTagsScript = fileURLToPath(new URL("../.github/release-version.mjs", import.meta.url));

test("the setup action, SBOM, and image tags share the release version rules", async t => {
	/** @type {[string, string | undefined][]} */
	const versions = [
		["v1.2.3-rc.1", "1.2.3-rc.1"],
		["v1.2.3-rc.1-1-gabc1234", "1.2.3-rc.1-1-gabc1234"],
		["v1.2.3-rc.1+build-linux.01", "1.2.3-rc.1_build-linux.01"],
		["v1.2.3+build-linux.01", "1.2.3_build-linux.01 1.2 1 latest"],
		["v1.2.3+build-1-gabc1234", "1.2.3_build-1-gabc1234 1.2 1 latest"],
		["v01.2.3", undefined],
		["v1.02.3", undefined],
		["v1.2.03", undefined],
		["v1.2.3-01", undefined],
		["v1.2.3-rc..1", undefined],
		["v1.2.3+..", undefined],
	];
	for (const [version, imageTags] of versions) {
		await t.test(version, async t => {
			const document = () => spdxDocument({
				version,
				commit: "a".repeat(40),
				created: "2026-11-29T02:22:00Z",
				copyright: "Copyright (c) 2026 Kaj Kowalski",
				files: [{ name: "envctl-linux-amd64", bytes: Buffer.from(binary) }],
			});
			const docker = spawnSync(process.execPath, [imageTagsScript, version], { encoding: "utf8" });
			const exact = fixture(t, { env: { INPUT_VERSION: version }, reported: version });
			if (imageTags === undefined) {
				await assert.rejects(setup(exact.env, exact.run, exact.get), /must be empty, latest, or a release tag/);
				assert.deepEqual(exact.calls, []);
				assert.throws(document, /SemVer tag/);
				assert.equal(docker.status, 1);
				assert.match(docker.stderr, /Invalid release tag/);
				return;
			}
			assert.equal(document().packages[0].versionInfo, version);
			assert.equal(docker.status, 0, docker.stderr);
			assert.equal(docker.stdout.trim(), imageTags);
			assert.equal((await setup(exact.env, exact.run, exact.get)).version, version);
			assert.match(exact.calls[0][1], /\/releases\/download\//);
			assert.ok(exact.calls[0][1].endsWith(`/${version}/SHA256SUMS`));

			const latest = fixture(t, { reported: version });
			assert.equal((await setup(latest.env, latest.run, latest.get)).version, version);
			assert.ok(latest.calls[0][1].endsWith("/latest/download/SHA256SUMS"));

			const fallback = fixture(t, {
				env: { INPUT_VERSION: "" },
				archiveVersion: `${version}\n`,
				reported: version,
			});
			assert.equal((await setup(fallback.env, fallback.run, fallback.get)).version, version);
			assert.ok(fallback.calls[1][1].endsWith(`/download/${version}/SHA256SUMS`));
		});
	}
});

test("an archive can name a release whose build metadata resembles a describe suffix", async t => {
	const version = "v1.2.3+build-linux-1-gabc1234";
	const f = fixture(t, { env: { INPUT_VERSION: "" }, archiveVersion: `${version}\n`, reported: version });
	assert.equal((await setup(f.env, f.run, f.get)).version, version);
	assert.ok(f.calls[1][1].endsWith(`/download/${version}/SHA256SUMS`));
	assert.ok(f.calls[2][1].endsWith(`/download/${version}/envctl-linux-amd64`));
});

test("an archive past a release with build metadata falls back on HTTP 404", async t => {
	const version = "v1.2.3+build-linux-1-gabc1234";
	const f = fixture(t, {
		env: { INPUT_VERSION: "" },
		archiveVersion: `${version}\n`,
		releaseStatuses: { [version]: 404 },
	});
	assert.equal((await setup(f.env, f.run, f.get)).version, "v0.7.0");
	assert.ok(f.calls[1][1].endsWith(`/download/${version}/SHA256SUMS`));
	assert.ok(f.calls[2][1].endsWith("/latest/download/SHA256SUMS"));
});

test("a transient error looking up an archive's release stops the setup", async t => {
	const version = "v1.2.3+build-linux-1-gabc1234";
	const f = fixture(t, {
		env: { INPUT_VERSION: "" },
		archiveVersion: `${version}\n`,
		releaseStatuses: { [version]: 503 },
	});
	await assert.rejects(setup(f.env, f.run, f.get), /HTTP 503/);
	assert.ok(f.calls.every(([, target]) => !target.includes("/latest/download/")));
});

test("SemVer orders core and prerelease identifiers without ordering build metadata", () => {
	const cases = [
		["v1.2.3+build-z", "v1.2.3+build-a", 0],
		["v1.2.3-rc.1+build-z", "v1.2.3-rc.1+build-a", 0],
		["v9007199254740992.0.0", "v9007199254740993.0.0", -1],
		["v1.2.3-rc", "v1.2.3-rc.1", -1],
		["v1.2.3-rc.2", "v1.2.3-rc.11", -1],
		["v1.2.3-rc.11", "v1.2.3-rc.a", -1],
		["v1.2.3-rc.A", "v1.2.3-rc.a", -1],
		["v1.2.3-rc.1", "v1.2.3", -1],
	];
	for (const [first, second, order] of /** @type {[string, string, number][]} */ (cases)) {
		const left = parseReleaseTag(first);
		const right = parseReleaseTag(second);
		assert.ok(left && right);
		assert.equal(compareReleaseVersions(left, right), order);
		assert.equal(compareReleaseVersions(right, left), order === 0 ? 0 : -order);
	}
});

test("only the newest stable image moves the shorter tags", () => {
	const cases = [
		["v1.9.0", "v1.10.0+build-linux", "1.9.0"],
		["v1.10.0+build-linux", "v1.9.0", "1.10.0_build-linux 1.10 1 latest"],
		["v1.10.0-rc.1", "v1.9.0", "1.10.0-rc.1"],
		["v1.10.0+build-z", "v1.10.0+build-a", "1.10.0_build-z"],
		["v1.10.0+build-a", "v1.10.0+build-a", "1.10.0_build-a 1.10 1 latest"],
	];
	for (const [tag, latest, tags] of cases) {
		const docker = spawnSync(process.execPath, [imageTagsScript, tag, latest], { encoding: "utf8" });
		assert.equal(docker.status, 0, docker.stderr);
		assert.equal(docker.stdout.trim(), tags);
	}
});
