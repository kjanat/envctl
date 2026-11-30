#!/usr/bin/env node
// @ts-check
// Writes the image SBOM from the release binaries and what docker-index.sh
// recorded about the base image.
//
// Usage: image-sbom.mjs <image> <index digest> <release tag> <dist dir> <image info> <out>
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { imageSpdxDocument, licenseCopyright, releaseFiles } from "./sbom.mjs";

const [image, digest, version, dist, info, out] = process.argv.slice(2);
if (!out) throw new Error("Usage: image-sbom.mjs <image> <index digest> <release tag> <dist dir> <image info> <out>");
const { base, distro, manifests, packages } = JSON.parse(readFileSync(info, "utf8"));
const document = imageSpdxDocument({
	version,
	created: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
	copyright: licenseCopyright(),
	image,
	digest,
	base,
	distro,
	manifests,
	packages,
	files: releaseFiles(dist),
});
writeFileSync(out, `${JSON.stringify(document, null, "\t")}\n`);
console.log(`Wrote ${out}: ${document.packages.length} packages, ${document.files.length} files`);
