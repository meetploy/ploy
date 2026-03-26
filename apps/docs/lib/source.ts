import { loader } from "fumadocs-core/source";
import { createOpenAPI, attachFile } from "fumadocs-openapi/server";
import { icons } from "lucide-react";
import { createElement } from "react";

import { customIcons } from "./custom-icons";
import { docs } from "@/.source";

import type { InferPageType } from "fumadocs-core/source";

export const source = loader({
	icon(icon) {
		if (!icon) {
			return undefined;
		}
		if (icon in icons) {
			return createElement(icons[icon as keyof typeof icons]);
		}

		if (icon in customIcons) {
			const C = customIcons[icon];
			return createElement(C);
		}

		return undefined;
	},
	baseUrl: "/",

	source: docs.toFumadocsSource(),
	pageTree: {
		attachFile,
	},
});

export async function getLLMText(page: InferPageType<typeof source>) {
	// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
	const processed = await page.data.getText("processed");

	/* eslint-disable @typescript-eslint/restrict-template-expressions */
	return `# ${String(page.data.title)} (${page.url})

${processed}`;
	/* eslint-enable @typescript-eslint/restrict-template-expressions */
}

export const openapi = createOpenAPI({
	proxyUrl: "/api/proxy",
});
