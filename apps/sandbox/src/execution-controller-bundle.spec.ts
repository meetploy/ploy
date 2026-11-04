import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	executionControllerBundleMaterial,
	loadExecutionControllerBundle,
} from "./execution-controller-bundle.js";

import type * as FileSystem from "node:fs";

const state = vi.hoisted(() => ({
	files: new Map<string, Buffer>(),
	descriptors: new Map<
		number,
		{ name: string; offset: number; reads: number }
	>(),
	opened: [] as { path: string; flags: number }[],
	closed: [] as number[],
	next: 1,
	statMode: "normal",
	statCalls: 0,
	sourceActual: undefined as Buffer | undefined,
	readBytes: 0,
}));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof FileSystem>();
	return {
		...fs,
		openSync: (url: URL, flags: number) => {
			if (!(url instanceof URL)) {
				throw new Error("fixed URL required");
			}
			const name = url.pathname.split("/").at(-1)!;
			state.opened.push({ path: url.pathname, flags });
			if (state.statMode === "symlink") {
				throw new Error("PUBLIC synthetic ELOOP");
			}
			if (!state.files.has(name)) {
				throw new Error("PUBLIC synthetic absent artifact");
			}
			const fd = state.next++;
			state.descriptors.set(fd, { name, offset: 0, reads: 0 });
			return fd;
		},
		closeSync: (fd: number) => {
			state.closed.push(fd);
			state.descriptors.delete(fd);
		},
		fstatSync: (fd: number) => {
			const f = state.descriptors.get(fd)!;
			f.reads++;
			state.statCalls++;
			return {
				isFile: () => state.statMode !== "directory",
				nlink: state.statMode === "hardlink" ? 2 : 1,
				mode: state.statMode === "writable" ? 0o666 : 0o644,
				size:
					state.files.get(f.name)!.length +
					(state.statMode === "size-drift" && f.reads > 1 ? 1 : 0),
				dev: 1,
				ino: state.statMode === "inode-drift" && f.reads > 1 ? 2 : 1,
			};
		},
		readSync: (fd: number, buffer: Buffer, offset: number, length: number) => {
			const f = state.descriptors.get(fd)!;
			const bytes =
				f.name === "controller.mjs" && state.sourceActual
					? state.sourceActual
					: state.files.get(f.name)!;
			const count = Math.min(length, bytes.length - f.offset);
			bytes.copy(buffer, offset, f.offset, f.offset + count);
			f.offset += count;
			state.readBytes += count;
			return count;
		},
	};
});
function digest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}
function fixture(
	source = Buffer.from(
		"PUBLIC SYNTHETIC program bytes; NOT an approved or installed Root helper",
	),
) {
	const pin = { sha256: digest(source), bytes: source.length };
	const manifest = {
		...pin,
		version: 1,
		authorityClass: "root-controller-bundle",
		nodeTarget: 22,
		entry: "apps/sandbox/src/execution-guest-controller-main.ts",
		commands: ["install", "serve", "observe", "recipient-rpc"],
		externalImports: ["node:fs"],
		inputs: {
			"apps/sandbox/src/execution-guest-controller-main.ts": "a".repeat(64),
		},
	};
	state.files.set("controller.mjs", source);
	state.files.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
	return {
		pin,
		source,
		manifest,
		writeManifest: () =>
			state.files.set("manifest.json", Buffer.from(JSON.stringify(manifest))),
	};
}
function bundleTests() {
	beforeEach(() => {
		state.files.clear();
		state.descriptors.clear();
		state.opened.length = 0;
		state.closed.length = 0;
		state.next = 1;
		state.statMode = "normal";
		state.statCalls = 0;
		state.sourceActual = undefined;
		state.readBytes = 0;
	});
	it("requires explicit matching pin, holds immutable source privately and uses only fixed build URLs", () => {
		const f = fixture();
		const bundle = loadExecutionControllerBundle(f.pin);
		expect(bundle).toEqual(f.pin);
		expect(Object.isFrozen(bundle)).toBe(true);
		expect(executionControllerBundleMaterial(bundle)).toEqual({
			...f.pin,
			source: f.source.toString(),
		});
		expect(Object.isFrozen(executionControllerBundleMaterial(bundle))).toBe(
			true,
		);
		expect(state.opened.map((r) => r.path)).toEqual([
			new URL("./guest-controller/manifest.json", import.meta.url).pathname,
			new URL("./guest-controller/controller.mjs", import.meta.url).pathname,
		]);
		expect(state.closed).toEqual([1, 2]);
	});
	it.each([
		undefined,
		null,
		{},
		{ sha256: "a".repeat(64), bytes: 0 },
		{ sha256: "a".repeat(64), bytes: 1048577 },
		{ sha256: "a".repeat(64), bytes: 1, path: "/caller/program" },
	])(
		"denies missing/invalid/caller-path descriptors before filesystem reads: %j",
		(pin) => {
			expect(() => loadExecutionControllerBundle(pin)).toThrow(
				"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
			);
			expect(state.opened).toHaveLength(0);
		},
	);
	it.each([
		"manifest-pin",
		"manifest-size",
		"source-size",
		"source-hash",
		"missing-source",
		"missing-manifest",
	])("never recognizes mismatched or absent %s", (mode) => {
		const f = fixture();
		if (mode === "manifest-pin") {
			f.manifest.sha256 = "e".repeat(64);
		}
		if (mode === "manifest-size") {
			f.manifest.bytes++;
		}
		if (mode.startsWith("manifest-")) {
			f.writeManifest();
		}
		if (mode === "source-size") {
			state.files.set("controller.mjs", Buffer.from("other"));
		}
		if (mode === "source-hash") {
			state.files.set("controller.mjs", Buffer.alloc(f.source.length, 0x61));
		}
		if (mode === "missing-source") {
			state.files.delete("controller.mjs");
		}
		if (mode === "missing-manifest") {
			state.files.delete("manifest.json");
		}
		expect(() => loadExecutionControllerBundle(f.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		expect(state.descriptors.size).toBe(0);
	});
	it.each([
		"symlink",
		"hardlink",
		"writable",
		"directory",
		"size-drift",
		"inode-drift",
	])("denies unsafe/changed artifact %s and closes descriptors", (mode) => {
		const f = fixture();
		state.statMode = mode;
		expect(() => loadExecutionControllerBundle(f.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		expect(state.descriptors.size).toBe(0);
	});
	it.each([
		"../private",
		"/private",
		"C:/private",
		"path\\private",
		"src/testing/fixture.js",
		"src/fixture.spec.js",
		"src/fixture.test.js",
	])("rejects invalid manifest input %s", (path) => {
		const f = fixture();
		Object.assign(f.manifest.inputs, { [path]: "a".repeat(64) });
		f.writeManifest();
		expect(() => loadExecutionControllerBundle(f.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
	});
	it("rejects runtime packages, expanded commands, unknown fields and duplicate JSON", () => {
		for (const mode of ["external", "command", "extra", "duplicate"]) {
			const f = fixture();
			if (mode === "external") {
				f.manifest.externalImports.push("caller-package");
			}
			if (mode === "command") {
				f.manifest.commands.push("arbitrary");
			}
			if (mode === "extra") {
				Object.assign(f.manifest, { callback: "forbidden" });
			}
			f.writeManifest();
			if (mode === "duplicate") {
				state.files.set(
					"manifest.json",
					Buffer.from(JSON.stringify(f.manifest).replace("{", '{"version":1,')),
				);
			}
			expect(() => loadExecutionControllerBundle(f.pin)).toThrow(
				"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
			);
		}
	});
	it("caps actual read bytes even when a source grows beyond its pre-read stat", () => {
		const f = fixture();
		state.sourceActual = Buffer.alloc(1048577, 0x61);
		const manifestLength = state.files.get("manifest.json")!.length;
		expect(() => loadExecutionControllerBundle(f.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		expect(state.readBytes).toBe(manifestLength + 1048577);
		expect(state.descriptors.size).toBe(0);
	});
	it("rejects non-UTF8/BOM-transformed source and never adopts serialized or forged artifact handles", () => {
		const f = fixture();
		const bundle = loadExecutionControllerBundle(f.pin);
		expect(() =>
			executionControllerBundleMaterial(JSON.parse(JSON.stringify(bundle))),
		).toThrow("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
		expect(() => executionControllerBundleMaterial({ ...bundle })).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		const invalid = fixture(Buffer.from([0xc3]));
		expect(() => loadExecutionControllerBundle(invalid.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		const bom = fixture(Buffer.from("\ufeffPUBLIC SYNTHETIC"));
		expect(() => loadExecutionControllerBundle(bom.pin)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
	});
	it("never treats the original explicitly recognized dff descriptor as a default for another fixed artifact", () => {
		fixture();
		const originalDff = Object.freeze({
			sha256:
				"dff3598ac024394e2ce69377c64296265f9386dbf7f641294b60c2919d84330e",
			bytes: 904288,
		});
		expect(() => loadExecutionControllerBundle(originalDff)).toThrow(
			"EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE",
		);
		expect(originalDff).toEqual({
			sha256:
				"dff3598ac024394e2ce69377c64296265f9386dbf7f641294b60c2919d84330e",
			bytes: 904288,
		});
		expect(state.opened).toHaveLength(1);
	});
}
describe(
	"fixed SERVER-only recognized bundle loading; synthetic filesystem NOT Root authority",
	bundleTests,
);
