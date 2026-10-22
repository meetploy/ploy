import Image from "next/image";

import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

/**
 * Shared layout configurations
 *
 * you can customise layouts individually from:
 * Home Layout: app/(home)/layout.tsx
 * Docs Layout: app/docs/layout.tsx
 */
export const baseOptions: BaseLayoutProps = {
	themeSwitch: {
		mode: "light-dark-system",
	},
	nav: {
		url: "/",
		title: (
			<>
				<div className="h-6 w-6 rounded-full bg-black dark:bg-white flex items-center justify-center">
					<Image src="/logo.png" alt="Ploy" width={18} height={18} />
				</div>
				Ploy
			</>
		),
	},
	githubUrl: "https://github.com/meetploy/ploy",
	links: [
		{
			text: "Dashboard",
			url: "https://meetploy.com/dashboard",
			active: "none",
		},
	],
};
