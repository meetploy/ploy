import { describe, expect, test } from "vitest";

import {
	hasBindings,
	validatePloyConfig,
	type PloyConfig,
} from "./ploy-config.js";

describe("hasBindings", () => {
	test("returns true for a cache-only config", () => {
		const config: PloyConfig = {
			kind: "worker",
			cache: { CACHE: "default" },
		};

		expect(hasBindings(config)).toBe(true);
	});

	test.each([
		["db", { db: { DB: "default" } }],
		["queue", { queue: { QUEUE: "default" } }],
		["cache", { cache: { CACHE: "default" } }],
		["state", { state: { STATE: "default" } }],
		["fs", { fs: { FILES: "default" } }],
	])("returns true when only %s is configured", (_label, partial) => {
		const config: PloyConfig = { kind: "worker", ...partial };

		expect(hasBindings(config)).toBe(true);
	});

	test("returns false for a config with no bindings", () => {
		const config: PloyConfig = { kind: "worker" };

		expect(hasBindings(config)).toBe(false);
	});
});

describe("validatePloyConfig env", () => {
	test("rejects a config that still declares env vars", () => {
		const config = {
			kind: "worker",
			env: { APP_NAME: "my-app" },
		} as PloyConfig;

		expect(() => validatePloyConfig(config)).toThrow(
			/'env' in ploy.yaml is no longer supported/,
		);
	});
});

describe("validatePloyConfig email", () => {
	test("accepts a binding with a default sender and allowed senders", () => {
		const config: PloyConfig = {
			kind: "worker",
			email: {
				binding: "EMAIL",
				from: "Acme <hello@acme.ploy.email>",
				allowed_from: ["*@acme.ploy.email", "support@mail.acme.com"],
			},
		};

		expect(validatePloyConfig(config).email).toEqual(config.email);
		expect(hasBindings(config)).toBe(true);
	});

	test("accepts receive-only config and receive addresses as senders", () => {
		expect(() =>
			validatePloyConfig({
				kind: "worker",
				email: { receive: ["support@acme.ploy.email", "*@in.acme.com"] },
			}),
		).not.toThrow();
		expect(() =>
			validatePloyConfig({ kind: "worker", email: { inbox: true } }),
		).not.toThrow();
		expect(() =>
			validatePloyConfig({
				kind: "worker",
				email: {
					binding: "EMAIL",
					from: "support@acme.ploy.email",
					allowed_from: ["news@acme.ploy.email"],
					receive: ["support@acme.ploy.email"],
				},
			}),
		).not.toThrow();
	});

	test.each([
		[{ email: "EMAIL" }, /'email' in ploy.yaml must be an object/],
		[{ email: { binding: "email" } }, /Invalid email binding name 'email'/],
		[{ email: { binding: "PLOY_EMAIL" } }, /Reserved email binding name/],
		[
			{ email: { binding: "EMAIL", from: "not an address" } },
			/Invalid 'email.from'/,
		],
		[
			{ email: { binding: "EMAIL", allowed_from: "*@acme.com" } },
			/must be a list/,
		],
		[
			{ email: { binding: "EMAIL", allowed_from: ["acme.com"] } },
			/Invalid sender pattern 'acme.com'/,
		],
		[
			{
				email: {
					binding: "EMAIL",
					from: "hello@other.com",
					allowed_from: ["*@acme.com"],
				},
			},
			/not covered by email.allowed_from/,
		],
		[{ email: { from: "hello@acme.com" } }, /'email.binding' is required/],
		[{ email: { receive: "support@acme.com" } }, /must be a list/],
		[{ email: { receive: ["support"] } }, /Invalid receive pattern 'support'/],
		[{ email: { inbox: "yes" } }, /'email.inbox' in ploy.yaml must be true/],
	])("rejects %j", (partial, error) => {
		const config = { kind: "worker", ...partial } as unknown as PloyConfig;

		expect(() => validatePloyConfig(config)).toThrow(error);
	});
});

describe("validatePloyConfig deploy", () => {
	test("accepts ignored branches and skip markers", () => {
		const config: PloyConfig = {
			kind: "worker",
			deploy: { ignored_branches: "^assets/", skip_markers: ["[wip]"] },
		};

		expect(validatePloyConfig(config).deploy).toEqual(config.deploy);
	});

	test.each([
		[{ deploy: "^assets/" }, /'deploy' in ploy.yaml must be a mapping/],
		[{ deploy: { ignored_branches: 1 } }, /must be a string/],
		[{ deploy: { ignored_branches: "^(a+)+$" } }, /too complex/],
		[{ deploy: { skip_markers: "[wip]" } }, /must be a list of strings/],
		[{ deploy: { skip_markers: [""] } }, /must not be empty/],
	])("rejects %j", (partial, error) => {
		const config = { kind: "worker", ...partial } as unknown as PloyConfig;

		expect(() => validatePloyConfig(config)).toThrow(error);
	});
});

describe("validatePloyConfig assets.directory", () => {
	test("accepts a relative assets directory and normalizes trailing slashes", () => {
		const config: PloyConfig = {
			kind: "dynamic",
			assets: { directory: "build/client/" },
		};

		const validated = validatePloyConfig(config);
		expect(validated.assets?.directory).toBe("build/client");
	});

	test("rejects an absolute assets directory", () => {
		const config: PloyConfig = {
			kind: "dynamic",
			assets: { directory: "/var/www" },
		};

		expect(() => validatePloyConfig(config)).toThrow(
			/'assets.directory' in ploy.yaml must be a relative path/,
		);
	});

	test("rejects path traversal in the assets directory", () => {
		const config: PloyConfig = {
			kind: "dynamic",
			assets: { directory: "../outside" },
		};

		expect(() => validatePloyConfig(config)).toThrow(
			/'assets.directory' in ploy.yaml cannot contain path traversal/,
		);
	});

	test("leaves assets config without a directory untouched", () => {
		const config: PloyConfig = {
			kind: "dynamic",
			assets: { binding: "ASSETS" },
		};

		const validated = validatePloyConfig(config);
		expect(validated.assets).toEqual({ binding: "ASSETS" });
	});
});

describe("validatePloyConfig migrations", () => {
	test("accepts a relative path outside the config directory", () => {
		const validated = validatePloyConfig({
			kind: "worker",
			migrations: "../../migrations/",
		});
		expect(validated.migrations).toBe("../../migrations");
	});

	test("rejects an absolute path", () => {
		expect(() =>
			validatePloyConfig({ kind: "worker", migrations: "/migrations" }),
		).toThrow("'migrations' in ploy.yaml must be a relative path");
	});

	test("rejects an empty string", () => {
		expect(() =>
			validatePloyConfig({ kind: "worker", migrations: "" }),
		).toThrow("'migrations' in ploy.yaml must be a non-empty string");
	});
});

describe("validatePloyConfig service", () => {
	test("accepts a project name and an object with a branch", () => {
		const config: PloyConfig = {
			kind: "worker",
			service: { API: "api", BILLING: { project: "billing", branch: "main" } },
		};

		expect(validatePloyConfig(config).service).toEqual(config.service);
	});

	test.each([
		[{ service: { api: "api" } }, /Invalid service binding name 'api'/],
		[{ service: { PLOY_API: "api" } }, /Reserved service binding name/],
		[{ service: { API: "My_API" } }, /Invalid target project 'My_API'/],
		[{ service: { API: 1 } }, /must be a target project name/],
		[{ service: { API: {} } }, /must name a target project/],
		[
			{ service: { API: { project: "api", branch: "" } } },
			/'branch' for service binding 'API'/,
		],
	])("rejects %j", (partial, error) => {
		const config = { kind: "worker", ...partial } as unknown as PloyConfig;

		expect(() => validatePloyConfig(config)).toThrow(error);
	});
});
describe("validatePloyConfig nextjs cache", () => {
	test.each(["disabled", "static"] as const)(
		"accepts %s without adding runtime resource bindings",
		(cache) => {
			const config = validatePloyConfig({ kind: "nextjs", nextjs: { cache } });
			expect(config.nextjs).toEqual({ cache });
			expect(hasBindings(config)).toBe(false);
		},
	);
	test("does not enable caching by default", () => {
		expect(validatePloyConfig({ kind: "nextjs" }).nextjs).toBeUndefined();
	});
	test.each([
		null,
		[],
		"static",
		false,
		{ cache: true },
		{ cache: "r2" },
		{ cache: "static", interception: true },
	])("rejects invalid configuration %j", (nextjs) => {
		const config = { kind: "nextjs", nextjs } as unknown as PloyConfig;
		expect(() => validatePloyConfig(config)).toThrow("nextjs");
	});
});
describe("validatePloyConfig nextjs cache", () => {
	test.each(["disabled", "static"] as const)(
		"accepts %s without adding runtime resource bindings",
		(cache) => {
			const config = validatePloyConfig({ kind: "nextjs", nextjs: { cache } });
			expect(config.nextjs).toEqual({ cache });
			expect(hasBindings(config)).toBe(false);
		},
	);
	test("does not enable caching by default", () => {
		expect(validatePloyConfig({ kind: "nextjs" }).nextjs).toBeUndefined();
	});
	test.each([
		null,
		[],
		"static",
		false,
		{ cache: true },
		{ cache: "r2" },
		{ cache: "static", interception: true },
	])("rejects invalid configuration %j", (nextjs) => {
		const config = { kind: "nextjs", nextjs } as unknown as PloyConfig;
		expect(() => validatePloyConfig(config)).toThrow("nextjs");
	});
});
describe("validatePloyConfig nextjs isr cache", () => {
	test("accepts isr without adding customer resource bindings", () => {
		const config = validatePloyConfig({
			kind: "nextjs",
			nextjs: { cache: "isr" },
		});
		expect(config.nextjs).toEqual({ cache: "isr" });
		expect(hasBindings(config)).toBe(false);
	});
	test.each(["ISR", "incremental", "r2"])(
		"rejects %s and names isr",
		(cache) => {
			const config = {
				kind: "nextjs",
				nextjs: { cache },
			} as unknown as PloyConfig;
			expect(() => validatePloyConfig(config)).toThrow(
				"must be 'disabled' or 'static' (read-only prerenders, no ISR), or 'isr' (incremental static regeneration)",
			);
		},
	);
});

describe("validatePloyConfig static hosting", () => {
	const site = { kind: "static", build: "pnpm build" } as const;
	test("validates static rules and rejects worker use", () => {
		const assets = {
			headers: { "/*": { "Content-Security-Policy": "default-src 'self'" } },
			redirects: [{ from: "/old", to: "/new" }],
		};
		expect(validatePloyConfig({ ...site, assets }).assets).toEqual(assets);
		expect(() => validatePloyConfig({ kind: "dynamic", assets })).toThrow(
			/require kind: static/,
		);
		expect(() =>
			validatePloyConfig({
				...site,
				assets: { headers: { "/*": { "Set-Cookie": "bad" } } },
			}),
		).toThrow(/assets.headers/);
	});
	test.each([
		["db", { db: { DATA: "data" } }],
		["queue", { queue: { TASKS: "tasks" } }],
		["workflow", { workflow: { JOB: "job" } }],
		["cron", { cron: { DAILY: "0 0 * * *" } }],
		["cache", { cache: { CACHE: "cache" } }],
		["state", { state: { STATE: "state" } }],
		["fs", { fs: { FILES: "files" } }],
		["sandbox", { sandbox: { BOX: "box" } }],
		["timer", { timer: { TIMER: "timer" } }],
		["service", { service: { API: "api" } }],
		["ai", { ai: true }],
		["agentSDK", { agentSDK: true }],
	] as const)("names the unsupported %s setting", (name, settings) => {
		expect(() => validatePloyConfig({ ...site, ...settings })).toThrow(
			new RegExp(`kind: static.*${name}`),
		);
		expect(() =>
			validatePloyConfig({ kind: "worker", ...settings }),
		).not.toThrow();
	});

	test("permits managed auth with or without its database, analytics and disabled bindings", () => {
		const config = {
			...site,
			auth: { binding: "AUTH_DB" },
			analytics: true,
			ai: false,
			agentSDK: false,
			queue: {},
			assets: { not_found_handling: "404-page" },
		} as const;
		expect(validatePloyConfig(config)).toMatchObject(config);
		const db = { AUTH_DB: "accounts" };
		expect(validatePloyConfig({ ...config, db })).toMatchObject({
			...config,
			db,
		});
		expect(() =>
			validatePloyConfig({ ...config, db: { ...db, DATA: "data" } }),
		).toThrow(/kind: static.*db/);
	});

	test.each([
		".",
		"./",
		"././",
		"",
		"  ",
		"/",
		"./node_modules/app",
		"public/.GIT",
		".env.dev",
		"D:/public",
		"dir\\out",
	])('rejects unsafe static out "%s"', (out) => {
		expect(() => validatePloyConfig({ ...site, out })).toThrow(/'out'/);
	});

	test("allows relative output directories and leaves worker output rules alone", () => {
		expect(validatePloyConfig({ ...site, out: "./public/dist/" }).out).toBe(
			"./public/dist",
		);
		expect(validatePloyConfig({ kind: "worker", out: "." }).out).toBe(".");
	});
});
