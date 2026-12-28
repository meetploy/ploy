import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
	new URL("./prune-optional-peers.mts", import.meta.url),
);

interface Manifest {
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional: boolean }>;
}

let deployment = "";

beforeEach(() => {
	deployment = mkdtempSync(join(tmpdir(), "prune-optional-peers-"));
});

afterEach(() => {
	rmSync(deployment, { recursive: true, force: true });
});

function writePackage(directory: string, name: string, manifest: Manifest) {
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({ name, version: "1.0.0", main: "index.js", ...manifest }),
	);
	writeFileSync(join(directory, "index.js"), `module.exports = "${name}";`);
}

function stored(entry: string, name = entry) {
	return join(deployment, "node_modules/.pnpm", entry, "node_modules", name);
}

function link(from: string, target: string) {
	mkdirSync(dirname(from), { recursive: true });
	symlinkSync(relative(dirname(from), target), from);
}

/** Adds a package the way pnpm stores it: its links are its siblings. */
function store(
	name: string,
	manifest: Manifest = {},
	links: Record<string, string> = {},
	entry = name.replace("/", "+"),
) {
	writePackage(stored(entry, name), name, manifest);
	for (const [linked, target] of Object.entries(links)) {
		link(stored(entry, linked), stored(target, linked));
	}
}

function deploy(manifest: Manifest, links: Record<string, string>) {
	writePackage(deployment, "service", manifest);
	for (const [linked, target] of Object.entries(links)) {
		link(join(deployment, "node_modules", linked), stored(target, linked));
	}
}

function prune(directory = deployment) {
	return spawnSync(process.execPath, ["--no-warnings", SCRIPT, directory], {
		encoding: "utf8",
	});
}

function load(name: string) {
	return spawnSync(process.execPath, ["-p", `require("${name}")`], {
		cwd: deployment,
		encoding: "utf8",
	}).stdout.trim();
}

const optionalPeer = (name: string): Manifest => ({
	peerDependencies: { [name]: "*" },
	peerDependenciesMeta: { [name]: { optional: true } },
});

describe("pruning a deployment", () => {
	it("removes an optional peer together with what only it needs", () => {
		deploy({ dependencies: { auth: "*" } }, { auth: "auth" });
		store("auth", optionalPeer("framework"), { framework: "framework" });
		store(
			"framework",
			{ dependencies: { "@scope/compiler": "*" } },
			{ "@scope/compiler": "@scope+compiler" },
		);
		store("@scope/compiler");

		expect(prune()).toMatchObject({ status: 0, stderr: "" });

		expect(existsSync(stored("auth"))).toBe(true);
		expect(existsSync(stored("framework"))).toBe(false);
		expect(existsSync(stored("@scope+compiler", "@scope/compiler"))).toBe(
			false,
		);
		expect(load("auth")).toBe("auth");
	});

	it("removes what no manifest of the deployment asks for", () => {
		deploy({}, { "root-tool": "root-tool" });
		store("root-tool");

		expect(prune().status).toBe(0);

		expect(existsSync(stored("root-tool"))).toBe(false);
	});

	it("keeps dependencies, optional dependencies and required peers", () => {
		deploy({ dependencies: { "@scope/a": "*" } }, { "@scope/a": "@scope+a" });
		store(
			"@scope/a",
			{
				dependencies: { direct: "*" },
				optionalDependencies: { native: "*" },
				peerDependencies: { required: "*" },
			},
			{ direct: "direct", native: "native", required: "required" },
		);
		store("direct");
		store("native");
		store("required");

		expect(prune().status).toBe(0);

		for (const name of ["direct", "native", "required"]) {
			expect(existsSync(stored(name)), name).toBe(true);
		}
	});

	it("keeps an optional peer that another package depends on", () => {
		deploy(
			{ dependencies: { orm: "*", database: "*" } },
			{ orm: "orm", database: "database" },
		);
		store("orm", optionalPeer("driver"), { driver: "driver" });
		store("database", { dependencies: { driver: "*" } }, { driver: "driver" });
		store("driver");

		expect(prune().status).toBe(0);

		expect(existsSync(stored("driver"))).toBe(true);
	});

	it("keeps only the copy of a package that is linked", () => {
		deploy({ dependencies: { orm: "*" } }, { orm: "orm@1_peer" });
		store("orm", {}, {}, "orm@1_peer");
		store("orm", {}, {}, "orm@1_other");

		expect(prune().status).toBe(0);

		expect(existsSync(stored("orm@1_peer", "orm"))).toBe(true);
		expect(existsSync(stored("orm@1_other", "orm"))).toBe(false);
	});

	it("follows dependencies that depend on each other", () => {
		deploy({ dependencies: { a: "*" } }, { a: "a" });
		store("a", { dependencies: { b: "*" } }, { b: "b" });
		store("b", { dependencies: { a: "*" } }, { a: "a" });

		expect(prune().status).toBe(0);

		expect(existsSync(stored("b"))).toBe(true);
	});

	it("accepts a missing optional dependency and a missing peer", () => {
		deploy({ dependencies: { a: "*" } }, { a: "a" });
		store("a", {
			optionalDependencies: { "other-platform": "*" },
			peerDependencies: { unmet: "*" },
		});

		expect(prune().status).toBe(0);
	});

	it("removes nothing when a dependency is missing", () => {
		deploy({ dependencies: { a: "*" } }, { a: "a", unused: "unused" });
		store("a", { dependencies: { missing: "*" } });
		store("unused");

		const result = prune();

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("a needs missing, which is not installed");
		expect(existsSync(stored("unused"))).toBe(true);
	});

	it("refuses a directory that pnpm did not deploy", () => {
		writePackage(deployment, "service", {});

		const result = prune();

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("is not a pnpm deployment");
	});
});
