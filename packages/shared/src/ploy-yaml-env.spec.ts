import { describe, expect, it } from "vitest";

import {
	getPloyYamlReferencedEnvironmentVariables,
	isProjectEnvironmentVariableDeclaredInPloyYaml,
	resolvePloyYamlEnvironmentVariables,
} from "./ploy-yaml-env.js";

describe("ploy.yaml environment helpers", () => {
	it("returns only $-referenced project setting keys", () => {
		expect(
			getPloyYamlReferencedEnvironmentVariables({
				API_BASE_URL: "https://api.example.com",
				SECRET_KEY: "$SECRET_KEY",
				DB_URL: "$DATABASE_URL",
			}),
		).toEqual({
			SECRET_KEY: "SECRET_KEY",
			DB_URL: "DATABASE_URL",
		});
	});

	it("checks whether a project setting key is declared in ploy.yaml", () => {
		const ployYamlEnv = {
			APP_NAME: "my-app",
			SECRET_KEY: "$SECRET_KEY",
		};

		expect(
			isProjectEnvironmentVariableDeclaredInPloyYaml(ployYamlEnv, "SECRET_KEY"),
		).toBe(true);
		expect(
			isProjectEnvironmentVariableDeclaredInPloyYaml(ployYamlEnv, "APP_NAME"),
		).toBe(false);
		expect(
			isProjectEnvironmentVariableDeclaredInPloyYaml(
				ployYamlEnv,
				"UNDECLARED_KEY",
			),
		).toBe(false);
	});

	it("resolves only ploy.yaml-declared values and does not inject unused project settings", () => {
		expect(
			resolvePloyYamlEnvironmentVariables(
				{
					APP_NAME: "my-app",
					SECRET_KEY: "$SECRET_KEY",
					DB_URL: "$DATABASE_URL",
				},
				{
					SECRET_KEY: "secret-value",
					DATABASE_URL: "postgres://db",
					UNUSED_KEY: "should-not-be-injected",
					APP_NAME: "should-not-override-hardcoded-value",
				},
			),
		).toEqual({
			APP_NAME: "my-app",
			SECRET_KEY: "secret-value",
			DB_URL: "postgres://db",
		});
	});

	it("falls back to process env for $ references only", () => {
		expect(
			resolvePloyYamlEnvironmentVariables(
				{
					SECRET_KEY: "$SECRET_KEY",
				},
				{},
				{
					SECRET_KEY: "from-process-env",
					UNUSED_KEY: "ignored",
				},
			),
		).toEqual({
			SECRET_KEY: "from-process-env",
		});
	});
});
