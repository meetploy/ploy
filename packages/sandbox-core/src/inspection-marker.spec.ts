import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { markerInspectionCommand } from "./inspection.js";

function probe(path: string, unprivileged = false): string {
	return execFileSync("/bin/sh", ["-c", markerInspectionCommand(path)], {
		encoding: "utf8",
		...(unprivileged && process.getuid?.() === 0
			? { uid: 65534, gid: 65534 }
			: {}),
	}).trim();
}
function markerProbeCases() {
	test("actual fixed Python probe distinguishes present, absent and ENOTDIR", () => {
		const root = mkdtempSync(join(tmpdir(), "ploy-inspect-marker-"));
		try {
			const present = join(root, "marker'quoted");
			writeFileSync(present, "ready");
			expect(probe(present)).toBe("present");
			expect(probe(join(root, "missing"))).toBe("absent");
			expect(probe(present + "/child")).toBe("absent");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("actual EACCES is unknown, never a false absence signal", () => {
		const root = mkdtempSync(join(tmpdir(), "ploy-inspect-denied-"));
		const denied = join(root, "denied");
		mkdirSync(denied);
		writeFileSync(join(denied, "marker"), "ready");
		chmodSync(root, 0o755);
		chmodSync(denied, 0);
		try {
			expect(probe(join(denied, "marker"), true)).toBe("unknown");
		} finally {
			chmodSync(denied, 0o700);
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("marker paths cannot inject shell commands", () => {
		const root = mkdtempSync(join(tmpdir(), "ploy-inspect-quote-"));
		try {
			const injected = join(root, "must-not-exist");
			expect(probe(join(root, "missing'; touch " + injected + "; #"))).toBe(
				"absent",
			);
			expect(existsSync(injected)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
}
describe.skipIf(
	process.platform === "win32" || !existsSync("/usr/bin/python3"),
)("fixed marker probe errno semantics", markerProbeCases);
