import { readFileSync, readdirSync } from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Runs inside a finished image, from standard input, started by
 * test-runtime-image.mjs. A service that starts only proves the modules it
 * loads at start, so this loads the others too:
 *
 * 1. every compiled module of the service, also those that no other one imports,
 * 2. every package that a loaded file imports or requires later, in a function.
 *
 * A module or package that is missing ends it with an error.
 */

const DIST = "/app/dist";

// These act when they are loaded. The image check starts the first itself.
const COMMANDS = {
	"serve.js": "the service",
	"boat-template.js": "creates a machine template",
	"egress-proxy.cjs": "starts a proxy, uses only Node's own modules",
	"guest-controller/controller.mjs": "a bundle for the machine",
};

// The packages that need these work without them.
const NOT_INSTALLED = {
	"supports-color": "debug: colours in a terminal",
	encoding: "node-fetch: text in other character sets",
	"@opentelemetry/winston-transport": "for services that log with winston",
};

const loaded = new Set();
registerHooks({
	load(url, context, next) {
		if (url.startsWith("file:")) {
			loaded.add(fileURLToPath(url));
		}
		return next(url, context);
	},
});

const modules = readdirSync(DIST, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name))
	.map((entry) => relative(DIST, join(entry.parentPath, entry.name)))
	.filter((path) => !/\.(spec|e2e)\.js$|^testing\//.test(path))
	.filter((path) => !Object.hasOwn(COMMANDS, path));
for (const path of modules) {
	await import(pathToFileURL(join(DIST, path)).href);
}

// Of the commands with imports, only what they import.
for (const path of ["serve.js", "boat-template.js"]) {
	const command = pathToFileURL(join(DIST, path));
	for (const [, name] of readFileSync(command, "utf8").matchAll(
		/\bfrom\s+["']([^"']+)["']/g,
	)) {
		await import(import.meta.resolve(name, command));
	}
}

const packages = new Set();
const missing = [];
for (const file of loaded) {
	const source = readFileSync(file, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|\s)\/\/.*$/gm, "");
	for (const [, call, name] of source.matchAll(
		/\b(import|require)\(\s*["'`]([^"'`$]+)["'`]\s*\)/g,
	)) {
		if (name.startsWith(".") || isBuiltin(name)) {
			continue;
		}
		let url;
		try {
			url =
				call === "import"
					? import.meta.resolve(name, pathToFileURL(file))
					: pathToFileURL(createRequire(file).resolve(name)).href;
		} catch {
			if (!Object.hasOwn(NOT_INSTALLED, name)) {
				missing.push(`${name}, needed by ${file}`);
			}
			continue;
		}
		if (!loaded.has(fileURLToPath(url))) {
			await import(url);
			packages.add(name);
		}
	}
}
if (missing.length > 0) {
	throw new Error(`Not in the image:\n${missing.join("\n")}`);
}
console.log(
	`Loaded ${String(modules.length)} modules of the service and ${String(packages.size)} packages used on demand: ${[...packages].sort().join(", ")}`,
);
process.exit(0);
