import { describe, expect, it } from "vitest";

import {
	configVersion,
	describeLoadedConfig,
	isReservedVariable,
} from "./config-version.js";

const scope = { projectId: "project", deploymentId: "deployment" };

function versions(
	stored: { key: string; value: string; version?: string | null }[],
	loaded: Record<string, string>,
) {
	return (
		JSON.parse(describeLoadedConfig({ ...scope, stored, loaded })) as {
			versions: Record<string, string>;
		}
	).versions;
}

describe("config versions", () => {
	it("limits its claim to one worker of one deployment", () => {
		expect(
			JSON.parse(describeLoadedConfig({ ...scope, stored: [], loaded: {} })),
		).toEqual({ coverage: "this-worker", ...scope, versions: {} });
	});

	it("reports only values the worker gets exactly as stored", () => {
		expect(
			versions(
				[
					{ key: "SAME", value: "a", version: "v1" },
					{ key: "SUBSTITUTED", value: "$PLOY_URL/x", version: "v2" },
					{ key: "SHADOWED", value: "mine", version: "v3" },
					{ key: "LEGACY", value: "b", version: null },
				],
				{
					SAME: "a",
					SUBSTITUTED: "https://app/x",
					SHADOWED: "theirs",
					LEGACY: "b",
				},
			),
		).toEqual({ SAME: "v1" });
	});

	it("leaves out a name stored twice, whichever row was loaded", () => {
		expect(
			versions(
				[
					{ key: "TWICE", value: "a", version: "v1" },
					{ key: "TWICE", value: "b", version: null },
				],
				{ TWICE: "a" },
			),
		).toEqual({});
	});

	it("never vouches for a name Ploy may set, even with an equal value", () => {
		for (const key of ["PLOY_URL", "PLOY_CONFIG_VERSIONS", "PLOY_AI_TOKEN"]) {
			expect(configVersion({ key, version: "v1" })).toBeNull();
			expect(
				versions([{ key, value: "a", version: "v1" }], { [key]: "a" }),
			).toEqual({});
		}
	});

	it("reserves only the names Ploy always sets", () => {
		expect(isReservedVariable("PLOY_CONFIG_VERSIONS")).toBe(true);
		expect(isReservedVariable("PLOY_URL")).toBe(true);
		expect(isReservedVariable("PLOY_API_KEY")).toBe(false);
	});
});
