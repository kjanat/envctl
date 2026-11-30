// @ts-check
import { pathToFileURL } from "node:url";

const releaseTagPattern =
	/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const numericIdentifier = /^\d+$/;

/** Parse the v-prefixed form of a SemVer 2.0.0 release tag. @param {string} tag */
export function parseReleaseTag(tag) {
	const match = releaseTagPattern.exec(tag);
	if (!match || match[0] !== tag) return undefined;
	const [, major, minor, patch, prereleaseText, buildText] = match;
	const prerelease = prereleaseText?.split(".") ?? [];
	if (prerelease.some(identifier => /^0\d+$/.test(identifier))) return undefined;
	return { major, minor, patch, prerelease, build: buildText?.split(".") ?? [] };
}

/** @typedef {NonNullable<ReturnType<typeof parseReleaseTag>>} ReleaseVersion */

/** @param {string} left @param {string} right */
function compareIdentifiers(left, right) {
	const leftNumeric = numericIdentifier.test(left);
	const rightNumeric = numericIdentifier.test(right);
	if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
	if (leftNumeric && left.length !== right.length) return Math.sign(left.length - right.length);
	return left < right ? -1 : Number(left > right);
}

/** Compare SemVer precedence, ignoring build metadata. @param {ReleaseVersion} left @param {ReleaseVersion} right */
export function compareReleaseVersions(left, right) {
	for (const field of /** @type {const} */ (["major", "minor", "patch"])) {
		const order = compareIdentifiers(left[field], right[field]);
		if (order !== 0) return order;
	}
	if (!left.prerelease.length || !right.prerelease.length) {
		return Number(!left.prerelease.length) - Number(!right.prerelease.length);
	}
	const sharedLength = Math.min(left.prerelease.length, right.prerelease.length);
	for (let i = 0; i < sharedLength; i++) {
		const order = compareIdentifiers(left.prerelease[i], right.prerelease[i]);
		if (order !== 0) return order;
	}
	return Math.sign(left.prerelease.length - right.prerelease.length);
}

/** @param {string} tag @param {string} latestTag */
function imageTagNames(tag, latestTag) {
	const version = parseReleaseTag(tag);
	if (!version) throw new Error(`Invalid release tag: ${JSON.stringify(tag)}`);
	const latest = latestTag ? parseReleaseTag(latestTag) : undefined;
	if (latestTag && !latest) throw new Error(`Invalid latest release tag: ${JSON.stringify(latestTag)}`);

	// OCI tags cannot contain the plus sign used for SemVer build metadata.
	const tags = [tag.slice(1).replace("+", "_")];
	// Keep GitHub's latest release as the alias target when precedence is tied.
	if (!version.prerelease.length && (!latest || tag === latestTag || compareReleaseVersions(version, latest) > 0)) {
		tags.push(`${version.major}.${version.minor}`, version.major, "latest");
	}
	return tags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [, , tag, latestTag = ""] = process.argv;
		console.log(imageTagNames(tag ?? "", latestTag).join(" "));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
