// @ts-check
import { spdxDocument } from "#github/sbom.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const commit = "1c66649b0a5e2be5e8e3ac7173ceb395a906da00";
const source = {
	version: "v0.8.0",
	commit,
	created: "2026-11-29T02:22:00Z",
	files: [
		{ name: "envctl-windows-amd64.exe", bytes: Buffer.from("windows") },
		{ name: "envctl-linux-amd64", bytes: Buffer.from("linux") },
	],
};

test("the document describes envctl at the release tag and commit", () => {
	const doc = spdxDocument(source);
	assert.equal(doc.spdxVersion, "SPDX-2.3");
	assert.equal(doc.SPDXID, "SPDXRef-DOCUMENT");
	assert.equal(doc.creationInfo.created, "2026-11-29T02:22:00Z");
	assert.match(doc.documentNamespace, /^https:\/\/github\.com\/kjanat\/envctl\/spdx\/v0\.8\.0\/[0-9a-f]{64}$/);
	assert.equal(doc.packages.length, 1);
	const [pkg] = doc.packages;
	assert.equal(pkg.versionInfo, "v0.8.0");
	assert.equal(pkg.downloadLocation, `git+https://github.com/kjanat/envctl@${commit}`);
	assert.equal(pkg.licenseDeclared, "MIT");
	assert.deepEqual(pkg.externalRefs, [
		{
			referenceCategory: "PACKAGE-MANAGER",
			referenceType: "purl",
			referenceLocator: "pkg:github/kjanat/envctl@v0.8.0",
		},
	]);
	assert.deepEqual(doc.relationships[0], {
		spdxElementId: "SPDXRef-DOCUMENT",
		relationshipType: "DESCRIBES",
		relatedSpdxElement: pkg.SPDXID,
	});
});

test("every binary carries SHA1 and SHA256 and is generated from envctl", () => {
	const doc = spdxDocument(source);
	assert.deepEqual(
		doc.files.map((f) => f.fileName),
		["./envctl-linux-amd64", "./envctl-windows-amd64.exe"],
	);
	const linux = doc.files[0];
	assert.deepEqual(linux.checksums, [
		{ algorithm: "SHA1", checksumValue: createHash("sha1").update("linux").digest("hex") },
		{ algorithm: "SHA256", checksumValue: createHash("sha256").update("linux").digest("hex") },
	]);
	for (const file of doc.files) {
		assert.match(file.SPDXID, /^SPDXRef-[A-Za-z0-9.-]+$/);
		assert.ok(
			doc.relationships.some(
				(r) =>
					r.spdxElementId === file.SPDXID
					&& r.relationshipType === "GENERATED_FROM"
					&& r.relatedSpdxElement === "SPDXRef-Package-envctl",
			),
		);
	}
});

test("the same inputs give the same document", () => {
	assert.deepEqual(spdxDocument(source), spdxDocument({ ...source, files: [...source.files].reverse() }));
});

test("a rebuilt binary at the same tag and commit gets a new namespace", () => {
	const rebuilt = {
		...source,
		files: [{ name: "envctl-linux-amd64", bytes: Buffer.from("rebuilt") }, source.files[0]],
	};
	assert.notEqual(spdxDocument(rebuilt).documentNamespace, spdxDocument(source).documentNamespace);
});

test("SemVer prerelease and build tags are accepted", () => {
	const rc = spdxDocument({ ...source, version: "v1.0.0-rc.1" });
	assert.equal(rc.packages[0].versionInfo, "v1.0.0-rc.1");
	assert.equal(rc.packages[0].externalRefs[0].referenceLocator, "pkg:github/kjanat/envctl@v1.0.0-rc.1");
	const build = spdxDocument({ ...source, version: "v1.0.0+build.5" });
	assert.equal(build.packages[0].externalRefs[0].referenceLocator, "pkg:github/kjanat/envctl@v1.0.0%2Bbuild.5");
});

test("malformed release inputs are rejected", () => {
	assert.throws(() => spdxDocument({ ...source, version: "v0.8" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, version: "v1.0.0-" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, version: "v1.2.3.4" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, commit: "1c66649" }), /full SHA/);
	assert.throws(() => spdxDocument({ ...source, created: "2026-11-29T02:22:00.000Z" }), /UTC seconds/);
	assert.throws(() => spdxDocument({ ...source, files: [] }), /at least one binary/);
});
