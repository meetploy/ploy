import { resolve } from "path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import dts from "vite-plugin-dts";

export default defineConfig({
	plugins: [
		react(),
		tailwindcss(),
		dts({
			// Without an explicit root, TypeScript 6+ emits declarations under src/.
			compilerOptions: { rootDir: resolve(__dirname, "src") },
			include: ["src"],
			exclude: ["src/**/*.stories.tsx"],
		}),
	],
	resolve: {
		alias: {
			"@": resolve(__dirname, "./src"),
		},
	},
	build: {
		lib: {
			entry: {
				index: resolve(__dirname, "src/index.ts"),
				"sql-codemirror": resolve(__dirname, "src/sql-codemirror.ts"),
				"sql-results-table": resolve(__dirname, "src/sql-results-table.ts"),
				analytics: resolve(__dirname, "src/analytics.ts"),
			},
			formats: ["es"],
		},
		rollupOptions: {
			external: [
				"react",
				"react-dom",
				"react/jsx-runtime",
				"lucide-react",
				/^@base-ui\/react/,
			],
			output: {
				preserveModules: false,
				banner: '"use client";',
			},
		},
	},
});
