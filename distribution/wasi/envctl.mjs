#!/usr/bin/env node
// @ts-check
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
import { createEditor } from "./host-edit.mjs";

const cwd = process.cwd();
const editor = createEditor(cwd);
const wasi = new WASI({
	version: "preview1",
	args: ["envctl", ...process.argv.slice(2)],
	env: process.env,
	preopens: { ".": cwd },
	returnOnExit: true,
});
/** @type {WebAssembly.Exports | undefined} */
let exports;

/** @param {number} ptr @param {number} len */
function view(ptr, len) {
	if (!(exports?.memory instanceof WebAssembly.Memory)) throw new Error("module has no memory");
	return new Uint8Array(exports.memory.buffer, ptr >>> 0, len >>> 0);
}

/** @param {() => number} operation */
function bridge(operation) {
	try {
		return operation();
	} catch (error) {
		console.error(`envctl host: ${error instanceof Error ? error.message : String(error)}`);
		return -1;
	}
}

try {
	const { instance } = await WebAssembly.instantiate(
		readFileSync(new URL("./envctl.wasm", import.meta.url)),
		{
			...wasi.getImportObject(),
			"envctl:edit": {
				/** @param {number} ptr @param {number} len @param {number} sizePtr */
				open: (ptr, len, sizePtr) => bridge(() => {
					const path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view(ptr, len));
					const size = view(sizePtr, 4);
					const edit = editor.open(path);
					new DataView(size.buffer, size.byteOffset, size.byteLength).setUint32(0, edit.size, true);
					return edit.handle;
				}),
				/** @param {number} handle @param {number} ptr @param {number} len */
				read: (handle, ptr, len) => bridge(() => {
					editor.read(handle, view(ptr, len));
					return 0;
				}),
				/** @param {number} handle @param {number} ptr @param {number} len */
				replace: (handle, ptr, len) => bridge(() => {
					editor.replace(handle, view(ptr, len));
					return 0;
				}),
			},
		},
	);
	exports = instance.exports;
	process.exitCode = wasi.start(instance);
} finally {
	editor.close();
}
