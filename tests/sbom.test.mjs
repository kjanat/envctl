// @ts-check
import { copyrightHolder, imageSpdxDocument, parseBuildInfo, spdxDocument } from "#github/sbom.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const commit = "1c66649b0a5e2be5e8e3ac7173ceb395a906da00";
const source = {
	version: "v0.8.0",
	commit,
	created: "2026-11-29T02:22:00Z",
	copyright: "Copyright (c) 2026 Kaj Kowalski",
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
	assert.equal(pkg.copyrightText, "Copyright (c) 2026 Kaj Kowalski");
	assert.ok(doc.files.every((f) => f.copyrightText === pkg.copyrightText));
	assert.deepEqual(pkg.externalRefs, [
		{
			referenceCategory: "PACKAGE-MANAGER",
			referenceType: "purl",
			referenceLocator: "pkg:github/kjanat/envctl@v0.8.0",
		},
		{
			referenceCategory: "SECURITY",
			referenceType: "cpe23Type",
			referenceLocator: "cpe:2.3:a:kjanat:envctl:0.8.0:*:*:*:*:*:*:*",
		},
	]);
	assert.equal(pkg.supplier, "Person: Kaj Kowalski");
	assert.equal(pkg.homepage, "https://github.com/kjanat/envctl");
	assert.match(pkg.summary ?? "", /^Edit one key/);
	assert.equal(pkg.sourceInfo, `Built by kjanat/envctl/.github/workflows/release.yml from v0.8.0 at ${commit}.`);
	assert.equal(pkg.releaseDate, "2026-11-29T02:22:00Z");
	assert.deepEqual(doc.creationInfo, {
		created: "2026-11-29T02:22:00Z",
		creators: ["Tool: envctl-release-sbom", "Person: Kaj Kowalski"],
		licenseListVersion: "3.27",
	});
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
		{ algorithm: "SHA512", checksumValue: createHash("sha512").update("linux").digest("hex") },
	]);
	assert.deepEqual(linux.fileTypes, ["BINARY"]);
	assert.equal(linux.comment, "envctl executable for linux/amd64.");
	assert.equal(doc.files[1].comment, "envctl executable for windows/amd64.");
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
		files: [source.files[0], { ...source.files[1], bytes: Buffer.from("rebuilt") }],
	};
	assert.notEqual(spdxDocument(rebuilt).documentNamespace, spdxDocument(source).documentNamespace);
});

test("duplicate release binary names are rejected", () => {
	const files = [...source.files, source.files[0]];
	assert.throws(() => spdxDocument({ ...source, files }), /Duplicate release binary: envctl-windows-amd64\.exe/);
});

test("SemVer prerelease and build tags are accepted", () => {
	const rc = spdxDocument({ ...source, version: "v1.0.0-rc.1" });
	assert.equal(rc.packages[0].versionInfo, "v1.0.0-rc.1");
	assert.equal(rc.packages[0].externalRefs?.[0].referenceLocator, "pkg:github/kjanat/envctl@v1.0.0-rc.1");
	const build = spdxDocument({ ...source, version: "v1.0.0+build.5" });
	assert.equal(build.packages[0].externalRefs?.[0].referenceLocator, "pkg:github/kjanat/envctl@v1.0.0%2Bbuild.5");
});

test("malformed release inputs are rejected", () => {
	assert.throws(() => spdxDocument({ ...source, version: "v0.8" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, version: "v1.0.0-" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, version: "v1.2.3.4" }), /SemVer tag/);
	assert.throws(() => spdxDocument({ ...source, commit: "1c66649" }), /full SHA/);
	assert.throws(() => spdxDocument({ ...source, created: "2026-11-29T02:22:00.000Z" }), /UTC seconds/);
	assert.throws(() => spdxDocument({ ...source, copyright: "" }), /one LICENSE line/);
	assert.throws(() => spdxDocument({ ...source, copyright: "Copyright\nmore" }), /one LICENSE line/);
	assert.throws(() => spdxDocument({ ...source, files: [] }), /at least one binary/);
});

test("the release timestamp must be a real date and time in UTC seconds", () => {
	for (
		const created of [
			"2026-99-99T99:99:99Z",
			"2026-02-29T02:22:00Z",
			"2026-04-31T02:22:00Z",
			"2026-11-29T24:00:00Z",
			"+010000-01-01T00:00:00Z",
		]
	) {
		assert.throws(() => spdxDocument({ ...source, created }), /UTC seconds/);
	}
	const created = "2028-02-29T23:59:59Z";
	assert.equal(spdxDocument({ ...source, created }).creationInfo.created, created);
});

const linuxInfo = `compiler=gcc
compiler_version=15.2.0
compiler_banner=gcc (Ubuntu 15.2.0-16ubuntu1) 15.2.0
libc=musl
libc_version=1.2.5-3build1
libc_purl=pkg:deb/ubuntu/musl-dev@1.2.5-3build1?arch=amd64&distro=ubuntu-26.04
libc_cpe=cpe:2.3:a:musl-libc:musl:1.2.5:*:*:*:*:*:*:*
libc_license=MIT
`;
const windowsInfo = `compiler=gcc
compiler_version=15.2.0
compiler_banner=gcc.exe (x86_64-posix-seh-rev0) 15.2.0\r
libc=mingw-w64 runtime
libc_version=13.0.0
libc_purl=pkg:generic/mingw-w64@13.0.0
`;

test("build info records the compiler and the statically linked C library", () => {
	const doc = spdxDocument({
		...source,
		builds: [
			parseBuildInfo("envctl-linux-amd64", linuxInfo),
			parseBuildInfo("envctl-windows-amd64.exe", windowsInfo.replace("\\r", "")),
		],
	});
	const gcc = doc.packages.filter(p => p.name === "gcc");
	assert.equal(gcc.length, 1, "one package per compiler version");
	assert.equal(gcc[0].versionInfo, "15.2.0");
	const musl = doc.packages.find(p => p.name === "musl");
	assert.equal(musl?.licenseDeclared, "MIT");
	assert.equal(musl?.primaryPackagePurpose, "LIBRARY");
	assert.deepEqual(musl?.externalRefs?.map(r => r.referenceType), ["purl", "cpe23Type"]);
	const mingw = doc.packages.find(p => p.name === "mingw-w64 runtime");
	assert.equal(mingw?.licenseDeclared, "NOASSERTION");
	assert.deepEqual(mingw?.externalRefs?.map(r => r.referenceType), ["purl"]);
	/** @param {string} type */
	const pairs = type =>
		doc.relationships.filter(r => r.relationshipType === type).map(r => [r.spdxElementId, r.relatedSpdxElement]);
	assert.deepEqual(pairs("STATIC_LINK"), [
		["SPDXRef-File-envctl-linux-amd64", musl?.SPDXID],
		["SPDXRef-File-envctl-windows-amd64.exe", mingw?.SPDXID],
	]);
	assert.deepEqual(pairs("BUILD_TOOL_OF"), [
		[gcc[0].SPDXID, "SPDXRef-File-envctl-linux-amd64"],
		[gcc[0].SPDXID, "SPDXRef-File-envctl-windows-amd64.exe"],
	]);
});

test("a darwin build has a compiler and no static C library", () => {
	const info = parseBuildInfo(
		"envctl-darwin-arm64",
		"compiler=Apple clang\ncompiler_version=17.0.0\ncompiler_banner=Apple clang version 17.0.0\n",
	);
	assert.equal(info.libc, null);
	assert.equal(info.compiler.name, "Apple clang");
});

test("malformed build info is rejected", () => {
	assert.throws(() => parseBuildInfo("envctl-linux-amd64", "compiler=gcc\n"), /no compiler_version/);
	assert.throws(() => parseBuildInfo("envctl-linux-amd64", "no equals sign\n"), /Malformed/);
	assert.throws(
		() => parseBuildInfo("envctl-linux-amd64", linuxInfo.replace("libc_purl=pkg:", "libc_purl=deb:")),
		/not a purl/,
	);
	assert.throws(
		() => spdxDocument({ ...source, builds: [parseBuildInfo("envctl-darwin-arm64", linuxInfo)] }),
		/not a release binary/,
	);
});

test("the copyright holder comes from the LICENSE line", () => {
	assert.equal(copyrightHolder("Copyright (c) 2026 Kaj Kowalski"), "Kaj Kowalski");
	assert.equal(copyrightHolder("Copyright 2024-2026 Some One"), "Some One");
	assert.throws(() => copyrightHolder("Copyright (c) 2026"), /No holder/);
});

const imageSource = {
	version: "v0.8.1",
	created: "2026-11-29T03:00:00Z",
	copyright: "Copyright (c) 2026 Kaj Kowalski",
	image: "ghcr.io/kjanat/envctl",
	digest: `sha256:${"a".repeat(64)}`,
	base: { name: "gcr.io/distroless/static-debian13", tag: "nonroot", digest: `sha256:${"b".repeat(64)}` },
	distro: "debian-13",
	manifests: [
		{ platform: "linux/amd64", digest: `sha256:${"c".repeat(64)}`, image: true },
		{ platform: "windows/amd64", digest: `sha256:${"d".repeat(64)}`, image: false },
	],
	packages: [
		{ name: "tzdata", version: "2026a-0+deb13u1", arch: "all" },
		{ name: "base-files", version: "13.8+deb13u2", arch: "arm64" },
		{ name: "base-files", version: "13.8+deb13u2", arch: "amd64" },
	],
	files: source.files,
};

test("the image SBOM describes the index, each platform's manifest, envctl, and the base", () => {
	const doc = imageSpdxDocument(imageSource);
	assert.equal(doc.name, "ghcr.io/kjanat/envctl-0.8.1");
	assert.match(doc.documentNamespace, /^https:\/\/github\.com\/kjanat\/envctl\/spdx\/image\/v0\.8\.1\/[0-9a-f]{64}$/);
	const [image, envctl, linux, windows, base, ...debs] = doc.packages;
	assert.equal(image.primaryPackagePurpose, "CONTAINER");
	assert.equal(image.filesAnalyzed, false, "the index holds manifests, not files");
	assert.equal(
		image.externalRefs?.[0].referenceLocator,
		`pkg:oci/envctl@sha256%3A${"a".repeat(64)}?repository_url=ghcr.io/kjanat/envctl&tag=0.8.1`,
	);
	assert.equal(envctl.downloadLocation, "git+https://github.com/kjanat/envctl@v0.8.1");

	assert.deepEqual([linux.name, linux.primaryPackagePurpose], ["ghcr.io/kjanat/envctl for linux/amd64", "CONTAINER"]);
	assert.deepEqual(
		[windows.name, windows.primaryPackagePurpose],
		["ghcr.io/kjanat/envctl for windows/amd64", "ARCHIVE"],
	);
	assert.equal(
		linux.externalRefs?.[0].referenceLocator,
		`pkg:oci/envctl@sha256%3A${"c".repeat(64)}?arch=amd64&repository_url=ghcr.io/kjanat/envctl&tag=0.8.1`,
	);
	// Files are named where they install, relative to their manifest.
	assert.deepEqual(doc.files.map(f => f.fileName), ["./usr/local/bin/envctl", "./usr/local/bin/envctl.exe"]);
	[linux, windows].forEach((pkg, i) => {
		assert.equal(pkg.filesAnalyzed, true);
		assert.equal(
			pkg.packageVerificationCode?.packageVerificationCodeValue,
			createHash("sha1").update(doc.files[i].checksums[0].checksumValue).digest("hex"),
		);
	});
	assert.equal(
		base.externalRefs?.[0].referenceLocator,
		`pkg:oci/static-debian13@sha256%3A${"b".repeat(64)}?repository_url=gcr.io/distroless/static-debian13&tag=nonroot`,
	);
	assert.deepEqual(debs.map(p => p.externalRefs?.[0].referenceLocator), [
		"pkg:deb/debian/base-files@13.8%2Bdeb13u2?arch=amd64&distro=debian-13",
		"pkg:deb/debian/base-files@13.8%2Bdeb13u2?arch=arm64&distro=debian-13",
		"pkg:deb/debian/tzdata@2026a-0%2Bdeb13u1?arch=all&distro=debian-13",
	]);

	const rel = doc.relationships.map(r => `${r.spdxElementId} ${r.relationshipType} ${r.relatedSpdxElement}`);
	for (
		const expected of [
			"SPDXRef-DOCUMENT DESCRIBES SPDXRef-Package-image",
			"SPDXRef-Package-image CONTAINS SPDXRef-Package-envctl",
			"SPDXRef-Package-image CONTAINS SPDXRef-Package-manifest-linux-amd64",
			"SPDXRef-Package-manifest-linux-amd64 DESCENDANT_OF SPDXRef-Package-base",
			"SPDXRef-Package-manifest-linux-amd64 CONTAINS SPDXRef-File-envctl-linux-amd64",
			"SPDXRef-Package-manifest-windows-amd64 CONTAINS SPDXRef-File-envctl-windows-amd64.exe",
			"SPDXRef-File-envctl-linux-amd64 GENERATED_FROM SPDXRef-Package-envctl",
			"SPDXRef-Package-base CONTAINS SPDXRef-Package-deb-tzdata-all",
		]
	) assert.ok(rel.includes(expected), expected);
	assert.ok(!rel.includes("SPDXRef-Package-manifest-windows-amd64 DESCENDANT_OF SPDXRef-Package-base"));
	const ids = new Set([...doc.packages, ...doc.files].map(e => e.SPDXID));
	assert.equal(ids.size, doc.packages.length + doc.files.length, "SPDX IDs are unique");
	for (const r of doc.relationships) {
		assert.ok(r.spdxElementId === "SPDXRef-DOCUMENT" || ids.has(r.spdxElementId), r.spdxElementId);
		assert.ok(ids.has(r.relatedSpdxElement), r.relatedSpdxElement);
	}
});

test("malformed image inputs are rejected", () => {
	assert.throws(() => imageSpdxDocument({ ...imageSource, digest: "sha256:abc" }), /image digest/);
	assert.throws(() => imageSpdxDocument({ ...imageSource, distro: "trixie" }), /debian-13/);
	assert.throws(() => imageSpdxDocument({ ...imageSource, files: [] }), /at least one binary/);
	assert.throws(
		() => imageSpdxDocument({ ...imageSource, manifests: imageSource.manifests.slice(0, 1) }),
		/No manifest/,
	);
});

test("the CPE escapes build metadata while the purl percent-encodes it", () => {
	const refs = spdxDocument({ ...source, version: "v1.0.0+build.5" }).packages[0].externalRefs;
	assert.deepEqual(refs?.map(r => r.referenceLocator), [
		"pkg:github/kjanat/envctl@v1.0.0%2Bbuild.5",
		"cpe:2.3:a:kjanat:envctl:1.0.0\\+build.5:*:*:*:*:*:*:*",
	]);
});
