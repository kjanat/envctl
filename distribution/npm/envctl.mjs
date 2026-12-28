#!/usr/bin/env node
// @ts-check
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";

const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);

/** @param {string} platform @param {string} arch */
function binaryName(platform, arch) {
	const os = platform === "win32" ? "windows" : platform;
	const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? arch : undefined;
	return cpu && `envctl-${os}-${cpu}${os === "windows" ? ".exe" : ""}`;
}

function launch() {
	const name = binaryName(process.platform, process.arch);
	const binary = name && fileURLToPath(new URL(`./binaries/${name}`, import.meta.url));
	if (!binary || !existsSync(binary)) {
		console.error(`envctl: no bundled binary for ${process.platform}/${process.arch}`);
		process.exitCode = 1;
		return;
	}

	const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
	/** @param {NodeJS.Signals} signal */
	const forward = (signal) => child.kill(signal);
	if (process.platform !== "win32") {
		for (const signal of signals) process.on(signal, forward);
	}
	let failed = false;
	child.on("error", (error) => {
		failed = true;
		console.error(`envctl: ${error.message}`);
		process.exitCode = 1;
	});
	child.on("close", (code, signal) => {
		for (const forwarded of signals) process.removeListener(forwarded, forward);
		if (failed) return;
		if (signal && process.platform !== "win32") {
			process.exitCode = 128 + constants.signals[signal];
			if (signal !== "SIGUSR1" && signal !== "SIGPIPE") process.kill(process.pid, signal);
		} else {
			process.exitCode = code ?? 1;
		}
	});
}

launch();
