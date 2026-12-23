import lint from "@steebchen/lint-base";
import importPlugin from "eslint-plugin-import";
import noRelativeImportPathsPlugin from "eslint-plugin-no-relative-import-paths";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		linterOptions: {
			reportUnusedDisableDirectives: "off",
		},
	},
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
			"@typescript-eslint/prefer-nullish-coalescing": "off",
			"@typescript-eslint/no-unnecessary-condition": "off",
			"@typescript-eslint/no-unsafe-assignment": "off",
			"@typescript-eslint/no-unsafe-member-access": "off",
			"@typescript-eslint/no-unsafe-call": "off",
			"@typescript-eslint/no-unsafe-return": "off",
			"@typescript-eslint/no-unsafe-argument": "off",
			"@typescript-eslint/restrict-template-expressions": "off",
			"@typescript-eslint/no-confusing-void-expression": "off",
			"@typescript-eslint/no-misused-promises": "off",
			"@typescript-eslint/await-thenable": "off",
			"@typescript-eslint/no-floating-promises": "off",
			"@typescript-eslint/require-await": "off",
			"@typescript-eslint/no-unnecessary-type-assertion": "warn",
			// Strips arguments inference cannot recover, e.g. useState<Set<string>>(new Set()).
			"@typescript-eslint/no-unnecessary-type-arguments": "off",
			"@typescript-eslint/no-unnecessary-type-parameters": "off",
			"@typescript-eslint/no-unnecessary-type-conversion": "off",
			"@typescript-eslint/use-unknown-in-catch-callback-variable": "off",
			"@typescript-eslint/no-unsafe-enum-comparison": "off",
			"@typescript-eslint/no-deprecated": "off",
			"@typescript-eslint/restrict-plus-operands": "warn",
			"@typescript-eslint/no-base-to-string": "off",
			"@typescript-eslint/prefer-reduce-type-parameter": "warn",
			"@typescript-eslint/only-throw-error": "warn",
			"@typescript-eslint/no-misused-spread": "warn",
			"@typescript-eslint/unbound-method": "off",
			"@typescript-eslint/no-redundant-type-constituents": "off",
			"@typescript-eslint/no-duplicate-type-constituents": "warn",
			"@typescript-eslint/no-extraneous-class": "warn",
			"@typescript-eslint/no-non-null-assertion": "off",
			"no-mixed-operators": "off",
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
		rules: {
			"@eslint-react/hooks-extra/no-direct-set-state-in-use-effect": "off",
			"@eslint-react/naming-convention/ref-name": "off",
			"@eslint-react/naming-convention/use-state": "off",
			"@eslint-react/no-array-index-key": "off",
			"@eslint-react/no-children-map": "off",
			"@eslint-react/no-unnecessary-use-callback": "off",
			"@eslint-react/no-unnecessary-use-memo": "off",
			"@eslint-react/prefer-use-state-lazy-initialization": "off",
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
			"**/next-env.d.ts",
			"myapp/**",
		],
	},
];
