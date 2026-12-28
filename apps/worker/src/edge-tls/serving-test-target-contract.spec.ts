import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const families = ["REDIS", "EDGE_REDIS", "REDIS_STREAMS"];
function setupPrefix() {
	const source = ts.createSourceFile(
		"serving-evidence.spec.ts",
		readFileSync(
			new URL("./serving-evidence.spec.ts", import.meta.url),
			"utf8",
		),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const register = source.statements.find(
		(node): node is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "registerEvidenceTests",
	);
	if (!register?.body) {
		throw Error("Existing fixture registration missing");
	}
	const before = register.body.statements.find(
		(node) =>
			ts.isExpressionStatement(node) &&
			ts.isCallExpression(node.expression) &&
			ts.isIdentifier(node.expression.expression) &&
			node.expression.expression.text === "beforeAll",
	);
	if (
		!before ||
		!ts.isExpressionStatement(before) ||
		!ts.isCallExpression(before.expression)
	) {
		throw Error("Existing fixture beforeAll missing");
	}
	const callback = before.expression.arguments[0];
	if (!ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) {
		throw Error("Existing fixture setup shape changed");
	}
	const statements = [...callback.body.statements];
	const cacheImport = statements.findIndex(
		(node) =>
			ts.isExpressionStatement(node) &&
			ts.isBinaryExpression(node.expression) &&
			ts.isIdentifier(node.expression.left) &&
			node.expression.left.text === "cache" &&
			ts.isAwaitExpression(node.expression.right),
	);
	if (cacheImport < 0) {
		throw Error("Existing cache import boundary missing");
	}
	const prefix = statements
		.slice(0, cacheImport)
		.map((node) => node.getText(source))
		.join("\n");
	return ts.transpileModule(prefix, {
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.CommonJS,
		},
	}).outputText;
}
function fakeSetup(input: Record<string, string> = {}) {
	const env = { ...input },
		writes: Record<string, string> = {};
	// Only the actual pre-import fixture statements run. No cache module, client or network is exposed.
	runInNewContext(
		setupPrefix(),
		{
			process: { env },
			vi: {
				stubEnv(key: string, value: string) {
					writes[key] = value;
					env[key] = value;
				},
			},
		},
		{ timeout: 1000 },
	);
	return { env, writes };
}
function expected(port: string, password: string) {
	return Object.fromEntries(
		families.flatMap((family) => [
			[family + "_HOST", "127.0.0.1"],
			[family + "_PORT", port],
			[family + "_PASSWORD", password],
		]),
	);
}
function targetContractTests() {
	describe("serving evidence test target binding before cache import, pure fake environment", () => {
		it("keeps the normal CI default port and empty-password behavior", () => {
			expect(fakeSetup().writes).toEqual(expected("6380", ""));
		});
		it("keeps the existing explicit-port empty-password behavior", () => {
			expect(
				fakeSetup({ PLOY_SERVING_TEST_REDIS_PORT: "32876" }).writes,
			).toEqual(expected("32876", ""));
		});
		it("binds an explicitly owned port AND password to all three families", () => {
			expect(
				fakeSetup({
					PLOY_SERVING_TEST_REDIS_PORT: "32876",
					PLOY_SERVING_TEST_REDIS_PASSWORD: "PUBLIC-fixture-only",
				}).writes,
			).toEqual(expected("32876", "PUBLIC-fixture-only"));
		});
		it("reconstructs the old declared-launcher risk without claiming the historical live client target", () => {
			const { writes } = fakeSetup({
				...expected("32876", "PUBLIC-fixture-only"),
				DATABASE_URL: "PUBLIC-independent-database",
				REDIS_URL: "PUBLIC-independent-cache",
			});
			expect(writes).toEqual(expected("6380", ""));
		});
		it("preserves independent DB/cache URL pins while binding the reviewed owned fixture", () => {
			const input = {
				...expected("32876", "PUBLIC-fixture-only"),
				DATABASE_URL: "PUBLIC-independent-database",
				REDIS_URL: "PUBLIC-independent-cache",
				PLOY_SERVING_TEST_REDIS_PORT: "32876",
				PLOY_SERVING_TEST_REDIS_PASSWORD: "PUBLIC-fixture-only",
			};
			const { env, writes } = fakeSetup(input);
			expect(writes).toEqual(expected("32876", "PUBLIC-fixture-only"));
			expect(env.DATABASE_URL).toBe(input.DATABASE_URL);
			expect(env.REDIS_URL).toBe(input.REDIS_URL);
		});
	});
}
targetContractTests();
