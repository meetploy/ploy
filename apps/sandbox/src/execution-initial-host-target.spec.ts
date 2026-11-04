import { describe, expect, it } from "vitest";

import {
	assertInitialHostPgEnvironment,
	initialHostPgPins,
	verifyInitialHostPgIdentity,
	INITIAL_HOST_PG_DOCKER_DSN,
	INITIAL_HOST_PG_NATIVE_DSN,
	INITIAL_HOST_PG_NATIVE_DIRECTORY,
} from "./testing/execution-initial-host-target.fixture.js";

const nativeRow = {
	name: "ploytest_initial_host",
	role: "postgres",
	port: 32849,
	directory: INITIAL_HOST_PG_NATIVE_DIRECTORY,
	version: "17.11 (Homebrew)",
	fsync: "on",
	full_page_writes: "on",
	synchronous_commit: "on",
};
describe("exact owned initial-host test targets", () => {
	it("preserves the Docker default and accepts only the separately verified native target", async () => {
		expect(assertInitialHostPgEnvironment(initialHostPgPins())).toBe(false);
		expect(
			assertInitialHostPgEnvironment(
				initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN),
			),
		).toBe(true);
		await verifyInitialHostPgIdentity(
			async () => ({ rows: [nativeRow] }),
			initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN),
		);
		await verifyInitialHostPgIdentity(
			async () => ({
				rows: [
					{ ...nativeRow, port: 5432, directory: "/var/lib/postgresql/data" },
				],
			}),
			initialHostPgPins(INITIAL_HOST_PG_DOCKER_DSN),
		);
	});
	it.each([
		"",
		INITIAL_HOST_PG_NATIVE_DSN.replace("32849", "5433"),
		INITIAL_HOST_PG_NATIVE_DSN.replace("32849", "32847"),
		INITIAL_HOST_PG_NATIVE_DSN.replace("127.0.0.1", "localhost"),
		INITIAL_HOST_PG_NATIVE_DSN + "?sslmode=disable",
		INITIAL_HOST_PG_NATIVE_DSN.replace("postgres:", "postgresql:"),
		INITIAL_HOST_PG_NATIVE_DSN.replace("/ploytest_initial_host", "/ploy"),
		INITIAL_HOST_PG_NATIVE_DSN.replace("PUBLIC-fixture-only", "other"),
	])("rejects unqualified target %s before any query", async (url) => {
		let queries = 0;
		await expect(
			verifyInitialHostPgIdentity(
				async () => {
					queries++;
					return { rows: [nativeRow] };
				},
				{ ...initialHostPgPins(), DATABASE_URL: url },
			),
		).rejects.toThrow();
		expect(queries).toBe(0);
	});
	it.each(
		Object.keys(initialHostPgPins()).filter((key) => key !== "DATABASE_URL"),
	)("requires exact cache pin %s before any query", async (key) => {
		let queries = 0;
		const env = initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN);
		env[key] = "shared";
		await expect(
			verifyInitialHostPgIdentity(async () => {
				queries++;
				return { rows: [nativeRow] };
			}, env),
		).rejects.toThrow();
		expect(queries).toBe(0);
	});
	it.each([
		"name",
		"role",
		"port",
		"directory",
		"version",
		"fsync",
		"full_page_writes",
		"synchronous_commit",
	])("denies actual native identity mismatch %s", async (key) => {
		await expect(
			verifyInitialHostPgIdentity(
				async () => ({ rows: [{ ...nativeRow, [key]: "wrong" }] }),
				initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN),
			),
		).rejects.toThrow("identity");
	});
	it.each([[[]], [[nativeRow, nativeRow]]])(
		"requires exactly one identity row",
		async (rows) => {
			await expect(
				verifyInitialHostPgIdentity(
					async () => ({ rows }),
					initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN),
				),
			).rejects.toThrow("identity");
		},
	);
});
