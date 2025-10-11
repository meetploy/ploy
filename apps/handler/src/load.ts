export const MIME_TYPES: Record<string, string> = {
	".js": "application/javascript",
	".mjs": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".ico": "image/x-icon",
	".txt": "text/plain",
	".html": "text/html",
};

interface FilesBinding {
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

interface DirectoryEntry {
	name: string;
	type: "file" | "directory";
}

export async function loadModulesFromFiles(
	filesBinding: FilesBinding,
	basePath = "",
	modulePrefix = "",
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const modules: Record<string, { js?: string; cjs?: string }> = {};

	async function walkDirectory(dirPath: string): Promise<void> {
		console.log("Fetching directory:", dirPath);
		const response = await filesBinding.fetch("http://dummy/" + dirPath);

		console.log("Response status:", response.status, "ok:", response.ok);

		if (!response.ok) {
			return;
		}

		const entries = (await response.json()) as DirectoryEntry[];
		console.log("Found entries:", entries.length);
		console.log("All entries:", entries.map((e) => e.name).join(", "));

		for (const entry of entries) {
			console.log("Entry:", entry.name, "Type:", entry.type);

			if (entry.name === "assets" || entry.name === "node_modules") {
				console.log("Skipping assets or node_modules directory");
				continue;
			}

			const fullPath = dirPath ? `${dirPath}${entry.name}` : entry.name;

			if (entry.type === "directory") {
				await walkDirectory(fullPath + "/");
			} else if (entry.type === "file") {
				console.log("Fetching file:", fullPath);
				const fileResponse = await filesBinding.fetch(
					"http://dummy/" + fullPath,
				);
				if (fileResponse.ok) {
					const content = await fileResponse.text();
					console.log("Got file content, length:", content.length);

					let modulePath = fullPath.startsWith("/")
						? fullPath.substring(1)
						: fullPath;
					if (modulePrefix) {
						modulePath = modulePrefix + modulePath;
					}

					if (fullPath.endsWith(".cjs")) {
						modules[modulePath] = { cjs: content };
					} else if (fullPath.endsWith(".js") || fullPath.endsWith(".mjs")) {
						modules[modulePath] = { js: content };
					}
				}
			}
		}
	}

	await walkDirectory(basePath);

	if (Object.keys(modules).length === 0) {
		throw new Error(`No modules found in ${basePath}`);
	}

	return modules;
}
