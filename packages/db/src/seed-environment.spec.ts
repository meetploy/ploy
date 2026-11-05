import { describe, expect, test } from "vitest";

import { assertLocalSeedEnvironment } from "./seed-environment.js";

describe("local fixture safety", () => {
	test.each(["localhost", "127.0.0.1", "[::1]"])(
		"accepts loopback database %s",
		(host) => {
			expect(() =>
				assertLocalSeedEnvironment({
					DATABASE_URL: `postgres://postgres:pw@${host}:15433/ploy`,
				}),
			).not.toThrow();
		},
	);
	test.each([
		{ NODE_ENV: "production" },
		{ HOSTED: "true" },
		{ DATABASE_URL: "postgres://postgres:pw@db.example.com/ploy" },
		{ DATABASE_URL: "postgres://postgres:pw@localhost.example.com/ploy" },
	])("refuses unsafe fixture target %j", (env) => {
		expect(() => assertLocalSeedEnvironment(env)).toThrow(
			"Test fixtures may only",
		);
	});
});
