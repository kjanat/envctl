// @ts-check
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = "kjanat/envctl";
const workflow = `${repo}/.github/workflows/release.yml`;
const tagPattern = /^v\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/;

/**
 * Runs a command and returns its stdout; `execFileSync` in production.
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: import("node:child_process").ExecFileSyncOptionsWithStringEncoding,
 * ) => string} Run
 */

/**
 * @typedef {object} Installed
 * @property {string} version Release tag the binary reports, e.g. `v0.7.2`.
 * @property {string} path Absolute path to the installed executable.
 */

/**
 * Downloads an envctl release, verifies its build provenance, and adds it to PATH.
 *
 * Provenance is the only check: `gh attestation verify` proves the file was
 * built by this repository's release workflow from the requested tag, which
 * already covers what checksum files and release digests would.
 *
 * @param {NodeJS.ProcessEnv} [env] Action environment (`INPUT_*`, `RUNNER_*`, `GITHUB_*`).
 * @param {Run} [run] Command runner, replaceable in tests.
 * @returns {Installed}
 */
export function setup(env = process.env, run = execFileSync) {
	const [temp, outputFile, pathFile] = ["RUNNER_TEMP", "GITHUB_OUTPUT", "GITHUB_PATH"].map(name => {
		const value = env[name];
		if (!value) throw new Error(`${name} is not set`);
		return value;
	});
	const os = { Linux: "linux", macOS: "darwin", Windows: "windows" }[env.RUNNER_OS ?? ""];
	const arch = { X64: "amd64", ARM64: "arm64" }[env.RUNNER_ARCH ?? ""];
	if (!os || !arch) throw new Error(`Unsupported runner: ${env.RUNNER_OS}/${env.RUNNER_ARCH}`);
	const ext = os === "windows" ? ".exe" : "";

	/** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
	const options = {
		encoding: "utf8",
		env: { ...env, GH_TOKEN: env.INPUT_TOKEN || env.GH_TOKEN },
		stdio: ["ignore", "pipe", "inherit"],
	};
	/** @param {string[]} args */
	const gh = (...args) => run("gh", args, options).trim();

	const requested = env.INPUT_VERSION?.trim() || "latest";
	// Without a tag, `gh release view` shows the latest stable (non-draft, non-prerelease) release.
	const version = requested === "latest"
		? gh("release", "view", "--repo", repo, "--json", "tagName", "--jq", ".tagName")
		: requested;
	// Also stops a crafted input such as `--repo=other/repo` from becoming a gh flag.
	if (!tagPattern.test(version)) throw new Error(`Not a release tag: ${JSON.stringify(version)}`);

	const directory = mkdtempSync(join(temp, "envctl-"));
	const path = join(directory, `envctl${ext}`);
	gh("release", "download", version, "--repo", repo, "--pattern", `envctl-${os}-${arch}${ext}`, "--output", path);
	// dprint-ignore
	gh("attestation", "verify", path,
		"--repo", repo, "--signer-workflow", workflow, "--source-ref", `refs/tags/${version}`);
	chmodSync(path, 0o755);

	const reported = run(path, ["--version"], { encoding: "utf8" }).trim();
	if (reported !== version) throw new Error(`Binary reports ${reported}; expected ${version}`);

	appendFileSync(outputFile, `version=${version}\npath=${path}\n`);
	appendFileSync(pathFile, `${directory}\n`);
	console.log(`Installed envctl ${version} (${os}-${arch}) with verified provenance.`);
	return { version, path };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		setup();
	} catch (error) {
		console.log(`::error::envctl setup failed: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	}
}
