// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { npmDistTag } from "#github/publish-npm.mjs";

test("an older stable release can't replace npm latest", async () => {
	const registry = async () => Response.json({ "dist-tags": { latest: "1.10.0" } });
	assert.equal(await npmDistTag("v1.9.9", registry), "backfill");
	assert.equal(await npmDistTag("v1.11.0", registry), "latest");
});

test("prereleases and metadata-only skips don't need a registry read", async () => {
	const noLookup = async () => { throw new Error("Unexpected registry lookup"); };
	assert.equal(await npmDistTag("v1.11.0-rc.1", noLookup), "next");
	await assert.rejects(npmDistTag("v1.11.0+build.5", noLookup), /Invalid npm release tag/);
});

test("no latest tag is different from a failed registry lookup", async () => {
	assert.equal(await npmDistTag("v0.9.1", async () => new Response(null, { status: 404 })), "latest");
	assert.equal(await npmDistTag("v0.9.1", async () => Response.json({ "dist-tags": { next: "0.9.1-rc.1" } })), "latest");
	await assert.rejects(npmDistTag("v0.9.1", async () => new Response(null, { status: 503 })), /HTTP 503/);
	await assert.rejects(npmDistTag("v0.9.1", async () => Response.json({})), /did not return dist-tags/);
});
