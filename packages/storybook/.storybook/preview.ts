import { useEffect } from "react";

import type { Preview, ReactRenderer } from "@storybook/react";
import type { DecoratorFunction } from "@storybook/types";

// eslint-disable-next-line import/order
import "../src/styles.css";

// Decorator to handle theme switching
const WithTheme: DecoratorFunction<ReactRenderer> = (Story, context) => {
	const theme = context.globals.theme || "light";

	useEffect(() => {
		const root = document.documentElement;
		if (theme === "dark") {
			root.classList.add("dark");
			root.classList.remove("light");
		} else {
			root.classList.add("light");
			root.classList.remove("dark");
		}
	}, [theme]);

	return Story();
};

const preview: Preview = {
	globalTypes: {
		theme: {
			description: "Global theme for components",
			toolbar: {
				title: "Theme",
				icon: "paintbrush",
				items: [
					{ value: "light", title: "Light", icon: "sun" },
					{ value: "dark", title: "Dark", icon: "moon" },
				],
				dynamicTitle: true,
			},
		},
	},
	initialGlobals: {
		theme: "light",
	},
	decorators: [WithTheme],
	parameters: {
		controls: {
			matchers: {
				color: /(background|color)$/i,
				date: /Date$/i,
			},
		},
		backgrounds: {
			disable: true,
		},
	},
};

export default preview;
