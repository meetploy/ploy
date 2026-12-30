import { describe, expect, it } from "vitest";

import {
	configVersions,
	newConfigVersion,
	validConfigVersion,
} from "./config-version.js";

describe("config versions", () => {
	it("issues a different version for every write, even in one millisecond", () => {
		const versions = Array.from(
			{ length: 100 },
			() => newConfigVersion().version,
		);
		expect(new Set(versions).size).toBe(100);
	});

	it("is unknown for a value stored without a version", () => {
		expect(validConfigVersion({ updatedAt: new Date() })).toBeNull();
		expect(
			validConfigVersion({ version: null, updatedAt: new Date() }),
		).toBeNull();
		expect(
			validConfigVersion({ version: newConfigVersion().version }),
		).toBeNull();
	});

	it("is void once a writer that does not know versions changed the row", () => {
		const stamp = newConfigVersion();
		expect(validConfigVersion(stamp)).toBe(stamp.version);
		expect(
			validConfigVersion({
				...stamp,
				updatedAt: new Date(stamp.updatedAt.getTime() + 1),
			}),
		).toBeNull();
	});

	it("leaves out unknown and duplicated names", () => {
		const known = newConfigVersion();
		expect(
			configVersions([
				{ key: "KNOWN", ...known },
				{ key: "LEGACY", version: null, updatedAt: new Date() },
				{ key: "TWICE", ...newConfigVersion() },
				{ key: "TWICE", version: null, updatedAt: new Date() },
			]),
		).toEqual({ KNOWN: known.version });
	});
});
