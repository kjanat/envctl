// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { npmDistTag } from "#github/publish-npm.mjs";

test("an older stable release can't replace npm latest", async () => {
	const registry = async () => Response.json({ versions: { "1.10.0": {} }, "dist-tags": { latest: "1.10.0" } });
	assert.equal(await npmDistTag("v1.9.9", registry), "backfill");
	assert.equal(await npmDistTag("v1.11.0", registry), "latest");
});

test("reruns skip exact published versions regardless of dist-tags", async () => {
	const registry = async () => Response.json({
		versions: { "1.9.9": {}, "1.10.0": {}, "1.11.0-rc.1": {}, "1.11.0-rc.2": {} },
		"dist-tags": { latest: "1.10.0", next: "1.11.0-rc.2" },
	});
	assert.equal(await npmDistTag("v1.9.9", registry), null);
	assert.equal(await npmDistTag("v1.10.0", registry), null);
	assert.equal(await npmDistTag("v1.11.0-rc.1", registry), null);
	assert.equal(await npmDistTag("v1.11.0-rc.2", registry), null);
	assert.equal(await npmDistTag("v1.11.0-rc.3", registry), "next");
});

test("invalid npm versions don't need a registry read", async () => {
	const noLookup = async () => { throw new Error("Unexpected registry lookup"); };
	await assert.rejects(npmDistTag("v1.11.0+build.5", noLookup), /Invalid npm release tag/);
});

test("no latest tag is different from a failed registry lookup", async () => {
	const notFound = async () => new Response(null, { status: 404 });
	assert.equal(await npmDistTag("v0.9.1", notFound), "latest");
	assert.equal(await npmDistTag("v0.9.1-rc.1", notFound), "next");
	assert.equal(await npmDistTag("v0.9.1", async () => Response.json({
		versions: { "0.9.1-rc.1": {} },
		"dist-tags": { next: "0.9.1-rc.1" },
	})), "latest");
	await assert.rejects(npmDistTag("v0.9.1", async () => new Response(null, { status: 503 })), /HTTP 503/);
	await assert.rejects(npmDistTag("v0.9.1-rc.1", async () => new Response(null, { status: 503 })), /HTTP 503/);
	await assert.rejects(npmDistTag("v0.9.1", async () => Response.json({})), /did not return versions/);
	await assert.rejects(npmDistTag("v0.9.1", async () => Response.json({ versions: {} })), /did not return dist-tags/);
});
