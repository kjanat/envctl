// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const releases = "https://github.com/kjanat/envctl/releases";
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
 * Downloads an envctl release, checks it against the release's `SHA256SUMS`,
 * and adds it to PATH.
 *
 * Both files come from the plain release download URL, so the action needs no
 * token, no GitHub CLI, and no API request; `releases/latest/download`
 * resolves the latest stable release by redirect.
 *
 * @param {NodeJS.ProcessEnv} [env] Action environment (`INPUT_*`, `RUNNER_*`, `GITHUB_*`).
 * @param {Run} [run] Command runner, replaceable in tests.
 * @param {typeof fetch} [get] HTTP client, replaceable in tests.
 * @returns {Promise<Installed>}
 */
export async function setup(env = process.env, run = execFileSync, get = fetch) {
	const [temp, outputFile, pathFile] = ["RUNNER_TEMP", "GITHUB_OUTPUT", "GITHUB_PATH"].map(name => {
		const value = env[name];
		if (!value) throw new Error(`${name} is not set`);
		return value;
	});
	const os = { Linux: "linux", macOS: "darwin", Windows: "windows" }[env.RUNNER_OS ?? ""];
	const arch = { X64: "amd64", ARM64: "arm64" }[env.RUNNER_ARCH ?? ""];
	if (!os || !arch) throw new Error(`Unsupported runner: ${env.RUNNER_OS}/${env.RUNNER_ARCH}`);
	const ext = os === "windows" ? ".exe" : "";
	const asset = `envctl-${os}-${arch}${ext}`;

	const requested = env.INPUT_VERSION?.trim() || "latest";
	// Keeps the input from steering the download URL anywhere but a release tag.
	if (requested !== "latest" && !tagPattern.test(requested)) {
		throw new Error(`version must be latest or a release tag such as v0.7.0, not ${JSON.stringify(requested)}`);
	}
	const base = `${releases}/${requested === "latest" ? "latest/download" : `download/${requested}`}`;

	/** @param {string} name Release asset name. */
	const download = async name => {
		const response = await get(`${base}/${name}`);
		if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}: ${base}/${name}`);
		return Buffer.from(await response.arrayBuffer());
	};
	const [sums, binary] = await Promise.all([download("SHA256SUMS"), download(asset)]);

	// `sha256sum` lines: `<hex>  <name>`, or `<hex> *<name>` in binary mode.
	const expected = sums.toString("utf8").split(/\r?\n/)
		.map(line => line.split(/ [ *]/))
		.find(([, name]) => name === asset)?.[0];
	const actual = createHash("sha256").update(binary).digest("hex");
	if (expected !== actual) throw new Error(`${asset} does not match SHA256SUMS`);

	const directory = mkdtempSync(join(temp, "envctl-"));
	const path = join(directory, `envctl${ext}`);
	writeFileSync(path, binary, { mode: 0o755 });

	const version = run(path, ["--version"], { encoding: "utf8" }).trim();
	if (requested !== "latest" && version !== requested) {
		throw new Error(`Binary reports ${version}; expected ${requested}`);
	}
	if (!tagPattern.test(version)) throw new Error(`Binary reports ${JSON.stringify(version)}, not a release tag`);

	appendFileSync(outputFile, `version=${version}\npath=${path}\n`);
	appendFileSync(pathFile, `${directory}\n`);
	console.log(`Installed envctl ${version} (${os}-${arch}); checksum verified.`);
	return { version, path };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	setup().catch(error => {
		console.log(`::error::envctl setup failed: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	});
}
