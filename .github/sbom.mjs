#!/usr/bin/env node
// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repository = "kjanat/envctl";
const packageId = "SPDXRef-Package-envctl";

/**
 * @typedef {object} ReleaseFile
 * @property {string} name
 * @property {Buffer} bytes
 */

/**
 * @typedef {object} ReleaseSource
 * @property {string} version
 * @property {string} commit
 * @property {string} created
 * @property {ReleaseFile[]} files
 */

/**
 * SPDX 2.3 requires a SHA1 checksum on every file.
 * @param {ReleaseSource} source
 */
export function spdxDocument({ version, commit, created, files }) {
	if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
		throw new Error(`Release version must be a SemVer tag such as v1.2.3 or v1.2.3-rc.1, not ${version}`);
	}
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Commit must be a full SHA, not ${commit}`);
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(created)) {
		throw new Error(`Created time must be UTC seconds, not ${created}`);
	}
	if (!files.length) throw new Error("A release SBOM needs at least one binary");
	const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
	const head = {
		spdxVersion: "SPDX-2.3",
		dataLicense: "CC0-1.0",
		SPDXID: "SPDXRef-DOCUMENT",
		name: `envctl-${version}`,
	};
	const body = {
		creationInfo: { created, creators: ["Tool: envctl-release-sbom"] },
		packages: [
			{
				name: "envctl",
				SPDXID: packageId,
				versionInfo: version,
				downloadLocation: `git+https://github.com/${repository}@${commit}`,
				filesAnalyzed: false,
				licenseConcluded: "MIT",
				licenseDeclared: "MIT",
				copyrightText: "NOASSERTION",
				primaryPackagePurpose: "APPLICATION",
				externalRefs: [
					{
						referenceCategory: "PACKAGE-MANAGER",
						referenceType: "purl",
						referenceLocator: `pkg:github/${repository}@${encodeURIComponent(version)}`,
					},
				],
			},
		],
		files: sorted.map(({ name, bytes }) => ({
			fileName: `./${name}`,
			SPDXID: `SPDXRef-File-${name}`,
			checksums: [
				{ algorithm: "SHA1", checksumValue: createHash("sha1").update(bytes).digest("hex") },
				{ algorithm: "SHA256", checksumValue: createHash("sha256").update(bytes).digest("hex") },
			],
			licenseConcluded: "MIT",
			copyrightText: "NOASSERTION",
		})),
		relationships: [
			{ spdxElementId: "SPDXRef-DOCUMENT", relationshipType: "DESCRIBES", relatedSpdxElement: packageId },
			...sorted.map(({ name }) => ({
				spdxElementId: `SPDXRef-File-${name}`,
				relationshipType: "GENERATED_FROM",
				relatedSpdxElement: packageId,
			})),
		],
	};
	const digest = createHash("sha256").update(JSON.stringify({ ...head, ...body })).digest("hex");
	return { ...head, documentNamespace: `https://github.com/${repository}/spdx/${version}/${digest}`, ...body };
}

/** @param {string[]} args */
function git(...args) {
	return execFileSync("git", args, { encoding: "utf8" }).trim();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const dist = resolve(process.argv[2] || "dist");
	const names = readdirSync(dist).filter((name) => name.startsWith("envctl-"));
	const document = spdxDocument({
		version: process.env.GITHUB_REF_NAME || git("describe", "--tags", "--exact-match"),
		commit: git("rev-parse", "HEAD"),
		created: new Date(git("log", "-1", "--format=%cI", "HEAD")).toISOString().replace(/\.\d{3}Z$/, "Z"),
		files: names.map((name) => ({ name, bytes: readFileSync(join(dist, name)) })),
	});
	const out = join(dist, "envctl.spdx.json");
	writeFileSync(out, `${JSON.stringify(document, null, "\t")}\n`);
	console.log(`Wrote ${out} for ${names.join(", ")}`);
}
