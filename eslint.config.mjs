import lint from "@steebchen/lint-base";
import importPlugin from "eslint-plugin-import";
import noRelativeImportPathsPlugin from "eslint-plugin-no-relative-import-paths";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		plugins: {
			import: importPlugin,
			"no-relative-import-paths": noRelativeImportPathsPlugin,
		},
		settings: {
			"import/resolver": {
				typescript: {
					alwaysTryTypes: true,
					project: [
						"./tsconfig.json",
						"./apps/*/tsconfig.json",
						"./packages/*/tsconfig.json",
					],
				},
			},
		},
		rules: {
			"@typescript-eslint/consistent-type-assertions": "off",
			"@typescript-eslint/triple-slash-reference": "off",
			// Strict type-checked rules - set to warn for gradual adoption
			"@typescript-eslint/prefer-nullish-coalescing": "warn",
			"@typescript-eslint/no-unnecessary-condition": "warn",
			"@typescript-eslint/no-unsafe-assignment": "warn",
			"@typescript-eslint/no-unsafe-member-access": "warn",
			"@typescript-eslint/no-unsafe-call": "warn",
			"@typescript-eslint/no-unsafe-return": "warn",
			"@typescript-eslint/no-unsafe-argument": "warn",
			"@typescript-eslint/restrict-template-expressions": "warn",
			"@typescript-eslint/no-confusing-void-expression": "warn",
			"@typescript-eslint/no-misused-promises": "warn",
			"@typescript-eslint/await-thenable": "warn",
			"@typescript-eslint/no-floating-promises": "warn",
			"@typescript-eslint/require-await": "warn",
			"@typescript-eslint/no-unnecessary-type-assertion": "warn",
			"@typescript-eslint/no-unnecessary-type-parameters": "warn",
			"@typescript-eslint/no-unnecessary-type-conversion": "warn",
			"@typescript-eslint/use-unknown-in-catch-callback-variable": "warn",
			"@typescript-eslint/no-unsafe-enum-comparison": "warn",
			"@typescript-eslint/no-deprecated": "warn",
			"@typescript-eslint/restrict-plus-operands": "warn",
			"@typescript-eslint/no-base-to-string": "warn",
			"@typescript-eslint/prefer-reduce-type-parameter": "warn",
			"@typescript-eslint/only-throw-error": "warn",
			"@typescript-eslint/no-misused-spread": "warn",
			"@typescript-eslint/unbound-method": "warn",
			"@typescript-eslint/no-redundant-type-constituents": "warn",
			"@typescript-eslint/no-duplicate-type-constituents": "warn",
			"@typescript-eslint/no-extraneous-class": "warn",
			"no-mixed-operators": "warn",
			"max-nested-callbacks": "off",
			complexity: "off",
			"max-depth": "off",
			"max-params": "off",
			"no-console": "error",
			"no-unused-vars": [
				"error",
				{
					vars: "all",
					args: "none",
					ignoreRestSiblings: false,
					varsIgnorePattern: "^_",
					argsIgnorePattern: "^_",
					caughtErrorsIgnorePattern: "^_",
				},
			],
			"import/no-useless-path-segments": [
				"error",
				{
					noUselessIndex: false,
				},
			],
			"import/order": [
				"error",
				{
					groups: [
						["builtin"],
						["external"],
						// Internals
						["internal", "unknown", "parent", "sibling", "index"],
						// Types
						["object", "type"],
					],
					"newlines-between": "always",
					alphabetize: { order: "asc", caseInsensitive: true },
					warnOnUnassignedImports: true,
					pathGroups: [
						{
							pattern: "^\\u0000",
							group: "builtin",
							position: "before",
						},
						{
							pattern: "@/**",
							group: "internal",
							position: "before",
						},
						{
							pattern: "@meetploy/**",
							group: "internal",
							position: "before",
						},
					],
					pathGroupsExcludedImportTypes: ["builtin", "type"],
				},
			],
			"no-relative-import-paths/no-relative-import-paths": [
				"error",
				{
					allowSameFolder: true,
					prefix: "@",
					rootDir: "./src",
				},
			],
		},
	},
	{
		files: [
			"**/*.spec.ts",
			"**/*.spec.tsx",
			"**/*.test.ts",
			"**/*.test.tsx",
			"**/*.e2e.ts",
			"**/test-utils/**",
			"apps/ui/**",
			"apps/docs/**",
		],
		rules: {
			"no-console": "off",
		},
	},
	{
		ignores: [
			"**/.tanstack/",
			"**/.next/",
			"**/.next-dev/",
			"**/.source/",
			"**/.output/",
			"**/.conductor/",
			"**/out/",
			"**/.content-collections/",
			"**/routeTree.gen.ts",
			"myapp/**",
		],
	},
];
