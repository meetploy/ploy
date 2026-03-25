import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ViteDevServer } from "vite";
import { defineConfig } from "vite";

import { normalizePathname } from "./src/App.tsx";
import { prerenderedRoutes, renderRoute } from "./src/entry-server.tsx";

function matchPrerenderedRoute(pathname: string) {
	const normalizedPathname = normalizePathname(pathname);

	return prerenderedRoutes.find(
		(route) => route.pathname === normalizedPathname,
	);
}

function injectRouteMarkup(html: string, pathname: string) {
	return html.replace(
		'<div id="root"></div>',
		`<div id="root">${renderRoute(pathname)}</div>`,
	);
}

async function resolveClientOutputDir(rootDir: string, outDir: string) {
	const cloudflareClientDir = join(rootDir, outDir, "client");
	try {
		await access(join(cloudflareClientDir, "index.html"));
		return cloudflareClientDir;
	} catch {
		return join(rootDir, outDir);
	}
}

function prerenderRoutesPlugin(): Plugin {
	let outDir = "dist";
	let rootDir = process.cwd();

	return {
		configResolved(config) {
			outDir = config.build.outDir;
			rootDir = config.root;
		},
		async configureServer(server: ViteDevServer) {
			server.middlewares.use(async (req, res, next) => {
				if (req.method !== "GET" || !req.url) {
					next();
					return;
				}

				const requestUrl = new URL(req.url, "http://localhost");
				const route = matchPrerenderedRoute(requestUrl.pathname);
				const acceptHeader = req.headers.accept;
				const acceptedTypes = Array.isArray(acceptHeader)
					? acceptHeader.join(",")
					: (acceptHeader ?? "");

				const expectsHtml =
					acceptedTypes.length === 0 ||
					acceptedTypes.includes("text/html") ||
					acceptedTypes.includes("*/*");

				if (!route || !expectsHtml) {
					next();
					return;
				}

				try {
					const template = await readFile(join(rootDir, "index.html"), "utf-8");
					const transformedTemplate = await server.transformIndexHtml(
						requestUrl.pathname,
						template,
					);

					res.setHeader("Content-Type", "text/html; charset=utf-8");
					res.end(injectRouteMarkup(transformedTemplate, route.pathname));
				} catch (error) {
					next(error instanceof Error ? error : new Error(String(error)));
				}
			});
		},
		name: "ploy-prerender-routes",
		async closeBundle() {
			const clientOutputDir = await resolveClientOutputDir(rootDir, outDir);
			const templatePath = join(clientOutputDir, "index.html");

			try {
				await access(templatePath);
			} catch {
				return;
			}

			const template = await readFile(templatePath, "utf-8");

			await Promise.all(
				prerenderedRoutes.map(async (route) => {
					const outputPath = join(clientOutputDir, route.outputPath);
					await mkdir(dirname(outputPath), { recursive: true });
					await writeFile(
						outputPath,
						injectRouteMarkup(template, route.pathname),
						"utf-8",
					);
				}),
			);
		},
	};
}

export default defineConfig({
	define: {
		__PLOY_MOCK_SERVER_URL__: JSON.stringify(
			process.env.PLOY_MOCK_SERVER_URL ?? "",
		),
	},
	plugins: [react(), tailwindcss(), cloudflare(), prerenderRoutesPlugin()],
});
