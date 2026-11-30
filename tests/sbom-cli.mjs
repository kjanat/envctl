// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../.github/sbom.mjs", import.meta.url));
const created = "2028-02-29T23:59:59Z";
const fixtureTag = "v1.2.3";
const binaries = [
	"envctl-darwin-amd64",
	"envctl-darwin-arm64",
	"envctl-freebsd-amd64",
	"envctl-linux-amd64",
	"envctl-linux-arm64",
	"envctl-windows-amd64.exe",
	"envctl-windows-arm64.exe",
];

test("the release SBOM CLI writes a valid document for exactly the input binaries", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "envctl-sbom-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dist = join(cwd, "dist");
	mkdirSync(dist);
	for (const name of binaries) writeFileSync(join(dist, name), name);
	writeFileSync(join(dist, "SHA256SUMS"), "not a binary\n");
	writeFileSync(
		join(dist, "build-info-envctl-windows-amd64.txt"),
		"compiler=gcc\ncompiler_version=15.2.0\ncompiler_banner=fixture compiler\n",
	);

	/** @param {...string} args */
	const git = (...args) =>
		execFileSync("git", [
			"-c",
			"user.name=SBOM Test",
			"-c",
			"user.email=sbom@example.invalid",
			"-c",
			"core.hooksPath=.git/no-hooks",
			"-c",
			"commit.gpgSign=false",
			"-c",
			"tag.gpgSign=false",
			...args,
		], {
			cwd,
			encoding: "utf8",
			env: { ...process.env, GIT_AUTHOR_DATE: created, GIT_COMMITTER_DATE: created },
		}).trim();

	git("init", "--quiet");
	git("commit", "--quiet", "--allow-empty", "-m", "SBOM fixture");
	git("tag", fixtureTag);
	const commit = git("rev-parse", "HEAD");

	for (const [versionEnvironment, expectedVersion] of [["", fixtureTag], ["v2.3.4", "v2.3.4"]]) {
		await t.test(versionEnvironment ? "VERSION overrides the Git tag" : "Git supplies the release tag", () => {
			const output = join(dist, "envctl.spdx.json");
			execFileSync(process.execPath, [cli, dist], { cwd, env: { ...process.env, VERSION: versionEnvironment } });
			execFileSync("pyspdxtools", ["-i", output], { stdio: "inherit" });
			/** @type {ReturnType<typeof import("#github/sbom.mjs").spdxDocument>} */
			const document = JSON.parse(readFileSync(output, "utf8"));
			assert.equal(document.creationInfo.created, created);
			assert.equal(document.packages[0].versionInfo, expectedVersion);
			assert.equal(document.packages[0].downloadLocation, `git+https://github.com/kjanat/envctl@${commit}`);
			const compiler = document.packages.find(pkg => pkg.name === "gcc");
			assert.ok(compiler);
			assert.equal(compiler.versionInfo, "15.2.0");
			assert.deepEqual(
				document.relationships.filter(relationship => relationship.relationshipType === "BUILD_TOOL_OF"),
				[{
					spdxElementId: compiler.SPDXID,
					relationshipType: "BUILD_TOOL_OF",
					relatedSpdxElement: "SPDXRef-File-envctl-windows-amd64.exe",
				}],
			);
			assert.deepEqual(
				document.files.map(
					({ fileName, checksums }) => [fileName, checksums.find(sum => sum.algorithm === "SHA256")?.checksumValue],
				),
				binaries.map(name => [`./${name}`, createHash("sha256").update(name).digest("hex")]),
			);
		});
	}
});
