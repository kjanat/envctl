#!/usr/bin/env node
// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildInfoName, checkReleaseBinaries, releaseBinaryNames } from "./release-binaries.mjs";
import { parseReleaseTag } from "./release-version.mjs";

const repository = "kjanat/envctl";
const homepage = `https://github.com/${repository}`;
const packageId = "SPDXRef-Package-envctl";
const summary = "Edit one key in an env file without disturbing anything else, "
	+ "and keep secrets out of your terminal while you do it.";
/** The SPDX license list the license IDs here refer to. */
const licenseListVersion = "3.27";

/**
 * @typedef {object} ReleaseFile
 * @property {string} name Release asset name, such as `envctl-linux-amd64`.
 * @property {Buffer} bytes
 */

/**
 * @typedef {object} Compiler
 * @property {string} name Such as `gcc` or `Apple clang`.
 * @property {string} version
 * @property {string} banner First line of `--version`.
 */

/**
 * A C library a binary links statically.
 * @typedef {object} Libc
 * @property {string} name Such as `glibc`.
 * @property {string} version
 * @property {string} purl
 * @property {string} [cpe]
 * @property {string} [license] SPDX license expression.
 */

/**
 * What build-info.sh recorded about one binary.
 * @typedef {object} BuildInfo
 * @property {string} binary Release asset name.
 * @property {Compiler} compiler
 * @property {Libc | null} libc
 */

/**
 * @typedef {object} ReleaseSource
 * @property {string} version Release tag, such as `v0.8.1`.
 * @property {string} commit Full SHA the tag points to.
 * @property {string} created Commit time in UTC seconds.
 * @property {string} copyright The `Copyright ...` line from LICENSE.
 * @property {ReleaseFile[]} files
 * @property {BuildInfo[]} [builds]
 */

/**
 * @typedef {object} ImagePackage A Debian package in the image's base.
 * @property {string} name
 * @property {string} version
 * @property {string} arch Debian architecture, such as `amd64`.
 */

/**
 * @typedef {object} ImageManifest One platform's manifest in the index.
 * @property {string} platform Such as `linux/amd64`.
 * @property {string} digest
 * @property {boolean} image Whether it is a runnable image, not an artifact for `oras pull`.
 */

/**
 * @typedef {object} ImageSource
 * @property {string} version Release tag, such as `v0.8.1`.
 * @property {string} created UTC seconds.
 * @property {string} copyright The `Copyright ...` line from LICENSE.
 * @property {string} image Repository, such as `ghcr.io/kjanat/envctl`.
 * @property {string} digest The index digest.
 * @property {{ name: string, tag: string, digest: string }} base The distroless base image.
 * @property {string} distro Debian release of the base, such as `debian-13`.
 * @property {ImageManifest[]} manifests
 * @property {ImagePackage[]} packages
 * @property {ReleaseFile[]} files The binaries the index holds.
 */

/**
 * @typedef {object} ExternalRef
 * @property {string} referenceCategory
 * @property {string} referenceType
 * @property {string} referenceLocator
 */

/**
 * @typedef {object} SpdxPackage
 * @property {string} name
 * @property {string} SPDXID
 * @property {string} versionInfo
 * @property {string} downloadLocation
 * @property {boolean} filesAnalyzed
 * @property {string} licenseConcluded
 * @property {string} licenseDeclared
 * @property {string} copyrightText
 * @property {string} [supplier]
 * @property {string} [homepage]
 * @property {string} [sourceInfo]
 * @property {string} [summary]
 * @property {string} [comment]
 * @property {string} [primaryPackagePurpose]
 * @property {string} [releaseDate]
 * @property {string} [builtDate]
 * @property {ExternalRef[]} [externalRefs]
 * @property {{ packageVerificationCodeValue: string }} [packageVerificationCode]
 * @property {string[]} [licenseInfoFromFiles]
 */

/** @param {{ version: string, created: string, copyright: string, files: ReleaseFile[] }} source */
function check({ version, created, copyright, files }) {
	if (!parseReleaseTag(version)) {
		throw new Error(`Release version must be a SemVer tag such as v1.2.3 or v1.2.3-rc.1, not ${version}`);
	}
	if (
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(created)
		|| new Date(created).toJSON()?.replace(/\.000Z$/, "Z") !== created
	) {
		throw new Error(`Created time must be UTC seconds, not ${created}`);
	}
	if (!/^Copyright .+$/.test(copyright)) throw new Error(`Copyright must be one LICENSE line, not ${copyright}`);
	if (!files.length) throw new Error("An SBOM needs at least one binary");
	const names = new Set();
	for (const { name } of files) {
		if (names.has(name)) throw new Error(`Duplicate release binary: ${name}`);
		names.add(name);
	}
}

/**
 * The holder in a `Copyright (c) 2026 Name` line.
 * @param {string} copyright
 */
export function copyrightHolder(copyright) {
	const holder = copyright.replace(/^Copyright\s+(?:\(c\)\s*|©\s*)?[\d\s,-]*/i, "").trim();
	if (!holder) throw new Error(`No holder in ${copyright}`);
	return holder;
}

/**
 * The OCI platform of a release asset name, such as `linux/amd64`.
 * @param {string} name
 */
function platformOf(name) {
	const match = /^envctl-([a-z0-9]+)-([a-z0-9]+)(?:\.exe)?$/.exec(name);
	if (!match) throw new Error(`Not a release binary: ${name}`);
	return `${match[1]}/${match[2]}`;
}

/**
 * An SPDX ID from free text.
 * @param {string} kind
 * @param {string} text
 */
const spdxId = (kind, text) => `SPDXRef-${kind}-${text.replace(/[^A-Za-z0-9.-]+/g, "-")}`;

/**
 * @param {"purl" | "cpe23Type"} type
 * @param {string} locator
 * @returns {ExternalRef}
 */
const externalRef = (type, locator) => ({
	referenceCategory: type === "purl" ? "PACKAGE-MANAGER" : "SECURITY",
	referenceType: type,
	referenceLocator: locator,
});

/** Fields of a package nobody has analysed the license or copyright of. */
const unanalysed = {
	downloadLocation: "NOASSERTION",
	filesAnalyzed: false,
	licenseConcluded: "NOASSERTION",
	licenseDeclared: "NOASSERTION",
	copyrightText: "NOASSERTION",
};

/**
 * envctl itself, at a commit or a tag.
 * @param {{ version: string, ref: string, created: string, copyright: string }} source
 * @returns {SpdxPackage}
 */
function envctlPackage({ version, ref, created, copyright }) {
	const plain = version.slice(1);
	return {
		name: "envctl",
		SPDXID: packageId,
		versionInfo: version,
		supplier: `Person: ${copyrightHolder(copyright)}`,
		downloadLocation: `git+${homepage}@${ref}`,
		filesAnalyzed: false,
		homepage,
		sourceInfo: `Built by ${repository}/.github/workflows/release.yml from ${version} at ${ref}.`,
		licenseConcluded: "MIT",
		licenseDeclared: "MIT",
		copyrightText: copyright,
		summary,
		primaryPackagePurpose: "APPLICATION",
		releaseDate: created,
		builtDate: created,
		externalRefs: [
			externalRef("purl", `pkg:github/${repository}@${encodeURIComponent(version)}`),
			// CPE 2.3 escapes every character but letters, digits, `.`, `-` and `_`.
			externalRef("cpe23Type", `cpe:2.3:a:kjanat:envctl:${plain.replace(/[^\w.-]/g, "\\$&")}:*:*:*:*:*:*:*`),
		],
	};
}

/**
 * @param {ReleaseFile[]} files Sorted by name.
 * @param {string} copyright
 */
function fileEntries(files, copyright) {
	/** @param {string} algorithm @param {Buffer} bytes */
	const sum = (algorithm, bytes) => ({
		algorithm: algorithm.toUpperCase(),
		checksumValue: createHash(algorithm).update(bytes).digest("hex"),
	});
	return files.map(({ name, bytes }) => ({
		fileName: `./${name}`,
		SPDXID: spdxId("File", name),
		fileTypes: ["BINARY"],
		checksums: [sum("sha1", bytes), sum("sha256", bytes), sum("sha512", bytes)],
		licenseConcluded: "MIT",
		copyrightText: copyright,
		comment: `envctl executable for ${platformOf(name)}.`,
	}));
}

/** @param {string} a @param {string} type @param {string} b */
const relation = (a, type, b) => ({ spdxElementId: a, relationshipType: type, relatedSpdxElement: b });

/**
 * @param {string} name
 * @param {string} created
 * @param {string} copyright
 * @param {string} tool
 */
const header = (name, created, copyright, tool) => ({
	spdxVersion: "SPDX-2.3",
	dataLicense: "CC0-1.0",
	SPDXID: "SPDXRef-DOCUMENT",
	name,
	creationInfo: {
		created,
		creators: [`Tool: ${tool}`, `Person: ${copyrightHolder(copyright)}`],
		licenseListVersion,
	},
});

/**
 * Puts a namespace that is unique to the content after the header.
 * @template {object} T
 * @param {ReturnType<typeof header>} head
 * @param {T} body
 * @param {string} path Namespace path before the digest.
 * @returns {ReturnType<typeof header> & { documentNamespace: string } & T}
 */
function seal(head, body, path) {
	const digest = createHash("sha256").update(JSON.stringify({ ...head, ...body })).digest("hex");
	return { ...head, documentNamespace: `${homepage}/spdx/${path}/${digest}`, ...body };
}

/**
 * Parses what build-info.sh wrote for a binary.
 * @param {string} binary Release asset name.
 * @param {string} text Its `key=value` lines.
 * @returns {BuildInfo}
 */
export function parseBuildInfo(binary, text) {
	/** @type {Record<string, string>} */
	const fields = {};
	for (const line of text.split(/\r?\n/)) {
		if (!line) continue;
		const eq = line.indexOf("=");
		if (eq < 1) throw new Error(`Malformed build info line for ${binary}: ${line}`);
		fields[line.slice(0, eq)] = line.slice(eq + 1);
	}
	/** @param {string} key */
	const need = key => {
		if (!fields[key]) throw new Error(`Build info for ${binary} has no ${key}`);
		return fields[key];
	};
	const compiler = { name: need("compiler"), version: need("compiler_version"), banner: need("compiler_banner") };
	if (!fields.libc) return { binary, compiler, libc: null };
	const purl = need("libc_purl");
	if (!purl.startsWith("pkg:")) throw new Error(`Build info for ${binary} has a libc_purl that is not a purl`);
	return {
		binary,
		compiler,
		libc: {
			name: fields.libc,
			version: need("libc_version"),
			purl,
			...(fields.libc_cpe && { cpe: fields.libc_cpe }),
			...(fields.libc_license && { license: fields.libc_license }),
		},
	};
}

/**
 * The release SBOM: envctl, each binary, the compiler that built it, and the C
 * library it links statically. SPDX 2.3 requires a SHA1 checksum on every file.
 * @param {ReleaseSource} source
 */
export function spdxDocument({ version, commit, created, copyright, files, builds = [] }) {
	check({ version, created, copyright, files });
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Commit must be a full SHA, not ${commit}`);
	const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
	for (const build of builds) {
		if (!sorted.some(file => file.name === build.binary)) {
			throw new Error(`Build info for ${build.binary}, which is not a release binary`);
		}
	}
	const byBinary = [...builds].sort((a, b) => a.binary.localeCompare(b.binary));

	/** @type {Map<string, { id: string, compiler: Compiler }>} */
	const compilers = new Map();
	/** @type {Map<string, { id: string, libc: Libc }>} */
	const libcs = new Map();
	for (const { compiler, libc } of byBinary) {
		const key = `${compiler.name}@${compiler.version}`;
		if (!compilers.has(key)) compilers.set(key, { id: spdxId("Package", `compiler-${compilers.size + 1}`), compiler });
		if (libc && !libcs.has(libc.purl)) libcs.set(libc.purl, { id: spdxId("Package", `libc-${libcs.size + 1}`), libc });
	}

	const head = header(`envctl-${version}`, created, copyright, "envctl-release-sbom");
	const body = {
		packages: /** @type {SpdxPackage[]} */ ([
			envctlPackage({ version, ref: commit, created, copyright }),
			...[...compilers.values()].map(({ id, compiler }) => ({
				name: compiler.name,
				SPDXID: id,
				versionInfo: compiler.version,
				...unanalysed,
				comment: `Compiler: ${compiler.banner}`,
				primaryPackagePurpose: "APPLICATION",
			})),
			...[...libcs.values()].map(({ id, libc }) => ({
				name: libc.name,
				SPDXID: id,
				versionInfo: libc.version,
				...unanalysed,
				licenseDeclared: libc.license ?? "NOASSERTION",
				primaryPackagePurpose: "LIBRARY",
				externalRefs: [
					externalRef("purl", libc.purl),
					...(libc.cpe ? [externalRef("cpe23Type", libc.cpe)] : []),
				],
			})),
		]),
		files: fileEntries(sorted, copyright),
		relationships: [
			relation("SPDXRef-DOCUMENT", "DESCRIBES", packageId),
			...sorted.map(({ name }) => relation(spdxId("File", name), "GENERATED_FROM", packageId)),
			...byBinary.flatMap(({ binary, compiler, libc }) => [
				relation(
					compilers.get(`${compiler.name}@${compiler.version}`)?.id ?? "",
					"BUILD_TOOL_OF",
					spdxId("File", binary),
				),
				...(libc ? [relation(spdxId("File", binary), "STATIC_LINK", libcs.get(libc.purl)?.id ?? "")] : []),
			]),
		],
	};
	return seal(head, body, version);
}

/**
 * The image SBOM: the index, a package for each platform's manifest holding
 * the binary at the path it installs to, envctl, and the distroless base with
 * its Debian packages.
 * @param {ImageSource} source
 */
export function imageSpdxDocument(source) {
	const { version, created, copyright, image, digest, base, distro, manifests, packages, files } = source;
	check({ version, created, copyright, files });
	for (const d of [digest, base.digest, ...manifests.map(m => m.digest)]) {
		if (!/^sha256:[0-9a-f]{64}$/.test(d)) throw new Error(`Not an image digest: ${d}`);
	}
	if (!/^[a-z]+-\d+$/.test(distro)) throw new Error(`Distro must be like debian-13, not ${distro}`);
	const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
	const debs = [...packages].sort((a, b) => a.name.localeCompare(b.name) || a.arch.localeCompare(b.arch));
	/**
	 * Such as `pkg:oci/debian@sha256%3A...?repository_url=docker.io/library/debian&tag=latest`.
	 * @param {string} reference @param {string} d @param {string} t @param {string} [arch]
	 */
	const oci = (reference, d, t, arch) =>
		`pkg:oci/${reference.slice(reference.lastIndexOf("/") + 1)}@${encodeURIComponent(d)}?`
		+ (arch ? `arch=${arch}&` : "")
		+ `repository_url=${reference}&tag=${encodeURIComponent(t)}`;
	const imageId = "SPDXRef-Package-image";
	const baseId = "SPDXRef-Package-base";
	const tag = version.slice(1);
	const supplier = `Person: ${copyrightHolder(copyright)}`;

	// Each binary sits at usr/local/bin/envctl in its own platform's manifest,
	// so each manifest is a package and the file is named relative to it.
	const platforms = fileEntries(sorted, copyright).map((file, i) => {
		const { name } = sorted[i];
		const platform = platformOf(name);
		const manifest = manifests.find(m => m.platform === platform);
		if (!manifest) throw new Error(`No manifest in the index for ${name}`);
		const [, arch] = platform.split("/");
		return {
			manifest,
			file: {
				...file,
				fileName: `./usr/local/bin/envctl${name.endsWith(".exe") ? ".exe" : ""}`,
				comment: `envctl executable for ${platform}, the release asset ${name}.`,
			},
			pkg: {
				name: `${image} for ${platform}`,
				SPDXID: spdxId("Package", `manifest-${platform}`),
				versionInfo: tag,
				supplier,
				...unanalysed,
				// SPDX lets a package contain files only when it sums them.
				filesAnalyzed: true,
				packageVerificationCode: {
					packageVerificationCodeValue: createHash("sha1").update(file.checksums[0].checksumValue).digest("hex"),
				},
				licenseInfoFromFiles: ["MIT"],
				primaryPackagePurpose: manifest.image ? "CONTAINER" : "ARCHIVE",
				comment: manifest.image ? "Runs with docker run." : "An artifact for oras pull.",
				externalRefs: [externalRef("purl", oci(image, manifest.digest, tag, arch))],
			},
		};
	});

	const head = header(`${image}-${tag}`, created, copyright, "envctl-image-sbom");
	const body = {
		packages: /** @type {SpdxPackage[]} */ ([
			{
				name: image,
				SPDXID: imageId,
				versionInfo: tag,
				supplier,
				...unanalysed,
				homepage,
				summary: "envctl for docker run, and every release binary for oras pull.",
				primaryPackagePurpose: "CONTAINER",
				externalRefs: [externalRef("purl", oci(image, digest, tag))],
			},
			envctlPackage({ version, ref: version, created, copyright }),
			...platforms.map(p => p.pkg),
			{
				name: base.name,
				SPDXID: baseId,
				versionInfo: base.tag,
				...unanalysed,
				primaryPackagePurpose: "CONTAINER",
				externalRefs: [externalRef("purl", oci(base.name, base.digest, base.tag))],
			},
			...debs.map(deb => ({
				name: deb.name,
				SPDXID: spdxId("Package", `deb-${deb.name}-${deb.arch}`),
				versionInfo: deb.version,
				supplier: "Organization: Debian",
				...unanalysed,
				externalRefs: [
					externalRef(
						"purl",
						`pkg:deb/debian/${deb.name}@${encodeURIComponent(deb.version)}?arch=${deb.arch}&distro=${distro}`,
					),
				],
			})),
		]),
		files: platforms.map(p => p.file),
		relationships: [
			relation("SPDXRef-DOCUMENT", "DESCRIBES", imageId),
			relation(imageId, "CONTAINS", packageId),
			...debs.map(deb => relation(baseId, "CONTAINS", spdxId("Package", `deb-${deb.name}-${deb.arch}`))),
			...platforms.flatMap(({ manifest, file, pkg }) => [
				relation(imageId, "CONTAINS", pkg.SPDXID),
				...(manifest.image ? [relation(pkg.SPDXID, "DESCENDANT_OF", baseId)] : []),
				relation(pkg.SPDXID, "CONTAINS", file.SPDXID),
				relation(file.SPDXID, "GENERATED_FROM", packageId),
			]),
		],
	};
	return seal(head, body, `image/${version}`);
}

/** The `Copyright ...` line from LICENSE. */
export function licenseCopyright() {
	return readFileSync(new URL("../LICENSE", import.meta.url), "utf8").match(/^Copyright .+$/m)?.[0] ?? "";
}

/**
 * The release binaries in a directory.
 * @param {string} dist
 * @returns {ReleaseFile[]}
 */
export function releaseFiles(dist) {
	return readdirSync(dist)
		.filter(name => /^envctl-[a-z0-9]+-[a-z0-9]+(?:\.exe)?$/.test(name))
		.map(name => ({ name, bytes: readFileSync(join(dist, name)) }));
}

/** @param {string[]} args */
function git(...args) {
	return execFileSync("git", args, { encoding: "utf8" }).trim();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const dist = resolve(process.argv[2] || "dist");
	const names = releaseBinaryNames();
	checkReleaseBinaries(dist, names);
	const files = names.map(name => ({ name, bytes: readFileSync(join(dist, name)) }));
	const builds = files.flatMap(({ name }) => {
		const info = join(dist, buildInfoName(name));
		try {
			return [parseBuildInfo(name, readFileSync(info, "utf8"))];
		} catch (error) {
			if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return [];
			throw error;
		}
	});
	const document = spdxDocument({
		version: process.env.VERSION || git("describe", "--tags", "--exact-match"),
		commit: git("rev-parse", "HEAD"),
		created: new Date(git("log", "-1", "--format=%cI", "HEAD")).toISOString().replace(/\.\d{3}Z$/, "Z"),
		copyright: licenseCopyright(),
		files,
		builds,
	});
	const out = join(dist, "envctl.spdx.json");
	writeFileSync(out, `${JSON.stringify(document, null, "\t")}\n`);
	const missing = files.filter(file => !builds.some(build => build.binary === file.name)).map(file => file.name);
	console.log(`Wrote ${out} for ${files.map(file => file.name).join(", ")}`);
	if (missing.length) console.log(`No build info for ${missing.join(", ")}`);
}
