// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseReleaseTag } from "./.github/release-version.mjs";

const releases = "https://github.com/kjanat/envctl/releases";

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
 * @property {string} version Version the binary reports, e.g. `v0.7.2`.
 * @property {string} path Absolute path to the installed executable.
 * @property {string} sha256 SHA-256 of the executable.
 * @property {"built" | "downloaded"} source Whether it was compiled here or downloaded.
 */

/**
 * Installs envctl and adds it to PATH.
 *
 * Without a `version` input it compiles the source the `uses:` ref points to,
 * which the runner has already fetched, with `make` and the runner's C
 * compiler, so it needs no network. Where that fails, and whenever `version` is
 * `latest` or a release tag, it downloads the release binary and checks it
 * against the release's `SHA256SUMS`, from the plain release URLs: no token, no
 * GitHub CLI, and no API request.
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

	const requested = env.INPUT_VERSION?.trim() ?? "";
	// Keeps the input from steering the download URL anywhere but a release tag.
	if (requested && requested !== "latest" && !parseReleaseTag(requested)) {
		throw new Error(`version must be empty, latest, or a release tag such as v0.7.0, not ${JSON.stringify(requested)}`);
	}

	/** @type {Buffer | undefined} */
	let binary;
	let wanted = requested;
	/** @type {Response | undefined} */
	let sourceChecksums;
	if (!requested) {
		const source = env.GITHUB_ACTION_PATH || dirname(fileURLToPath(import.meta.url));
		try {
			binary = build(source, ext, run);
		} catch (error) {
			const candidate = sourceTag(source);
			wanted = candidate?.tag ?? "latest";
			if (candidate?.ambiguous) {
				sourceChecksums = await get(`${downloadBase(candidate.tag)}/SHA256SUMS`);
				if (sourceChecksums.status === 404) {
					wanted = "latest";
					sourceChecksums = undefined;
				}
			}
			const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
			console.log(`::warning::Could not build envctl from source (${reason}); downloading ${wanted} instead.`);
		}
	}
	binary ??= await download(`envctl-${os}-${arch}${ext}`, wanted, get, sourceChecksums);
	const sha256 = createHash("sha256").update(binary).digest("hex");

	const directory = mkdtempSync(join(temp, "envctl-"));
	const path = join(directory, `envctl${ext}`);
	writeFileSync(path, binary, { mode: 0o755 });

	const version = run(path, ["--version"], { encoding: "utf8" }).trim();
	if (wanted) {
		if (wanted !== "latest" && version !== wanted) throw new Error(`Binary reports ${version}; expected ${wanted}`);
		if (!parseReleaseTag(version)) throw new Error(`Binary reports ${JSON.stringify(version)}, not a release tag`);
	}
	const source = wanted ? "downloaded" : "built";

	appendFileSync(outputFile, `version=${version}\npath=${path}\nsha256=${sha256}\nsource=${source}\n`);
	appendFileSync(pathFile, `${directory}\n`);
	// Actions logs render ANSI colours; NO_COLOR (https://no-color.org) turns them off.
	/** @param {string} code SGR parameters. @param {string} text */
	const paint = (code, text) => (env.NO_COLOR ? text : `\x1b[${code}m${text}\x1b[0m`);
	console.log(`${paint("1", "envctl")} ${paint("1;36", version)} ${paint("2", `${os}-${arch}`)} → ${path}`);
	const how = source === "built" ? paint("2", "built from source") : paint("1;32", "✓");
	console.log(`${paint("2", "sha256")} ${paint("33", sha256)} ${how}`);
	return { version, path, sha256, source };
}

/**
 * Builds envctl from the action's source with `make`, as a developer would, and
 * returns the executable. Throws when `make` or a C compiler is missing or the
 * build fails.
 *
 * `-Werror` and the other warning flags are left out: the runner's compiler is
 * not one this project tests, and a new warning must not break someone's CI.
 *
 * @param {string} source Directory holding the action's source.
 * @param {string} ext Executable suffix.
 * @param {Run} run
 * @returns {Buffer}
 */
function build(source, ext, run) {
	const target = `envctl${ext}`;
	run("make", ["-s", "-C", source, target, "CFLAGS=-O2 -std=c11 -Isrc"], {
		encoding: "utf8",
		stdio: ["ignore", "inherit", "inherit"],
	});
	return readFileSync(join(source, target));
}

/**
 * The release tag the source is, if it is exactly one. GitHub's tarballs, which
 * is how the runner fetches an action, expand `.archive-version` (see
 * `.gitattributes`); a git checkout leaves it as a placeholder.
 *
 * @param {string} source Directory holding the action's source.
 * @returns {{ tag: string, ambiguous: boolean } | undefined}
 */
function sourceTag(source) {
	try {
		const tag = readFileSync(join(source, ".archive-version"), "utf8").trim();
		if (!parseReleaseTag(tag)) return undefined;
		// A valid tag can contain the same suffix that git describe appends after a tag.
		return { tag, ambiguous: /-\d+-g[\da-f]+$/.test(tag) };
	} catch {
		return undefined;
	}
}

/** @param {string} requested `latest` or a release tag. */
function downloadBase(requested) {
	// `releases/latest/download` resolves the latest stable release by redirect.
	return `${releases}/${requested === "latest" ? "latest/download" : `download/${requested}`}`;
}

/**
 * Downloads a release binary and checks it against that release's `SHA256SUMS`.
 *
 * @param {string} asset Release asset name, e.g. `envctl-linux-amd64`.
 * @param {string} requested `latest` or a release tag.
 * @param {typeof fetch} get
 * @param {Response} [sourceChecksums] Response already fetched for an ambiguous archive tag.
 * @returns {Promise<Buffer>}
 */
async function download(asset, requested, get, sourceChecksums) {
	const base = downloadBase(requested);
	/** @param {string} name Release asset name. @param {Response} [existing] Previously fetched response. */
	const fetchAsset = async (name, existing) => {
		const response = existing ?? await get(`${base}/${name}`);
		if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}: ${base}/${name}`);
		return Buffer.from(await response.arrayBuffer());
	};
	const [sums, binary] = await Promise.all([fetchAsset("SHA256SUMS", sourceChecksums), fetchAsset(asset)]);

	// `sha256sum` lines: `<hex>  <name>`, or `<hex> *<name>` in binary mode.
	const expected = sums.toString("utf8").split(/\r?\n/)
		.map(line => line.split(/ [ *]/))
		.find(([, name]) => name === asset)?.[0];
	if (!expected) throw new Error(`SHA256SUMS lists no ${asset}`);
	const sha256 = createHash("sha256").update(binary).digest("hex");
	if (sha256 !== expected) throw new Error(`${asset} does not match SHA256SUMS: got ${sha256}, expected ${expected}`);
	return binary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	setup().catch(error => {
		console.log(`::error::envctl setup failed: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	});
}
