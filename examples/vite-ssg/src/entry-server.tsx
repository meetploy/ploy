import { renderToString } from "react-dom/server";

import App from "./App.tsx";

export const prerenderedRoutes = [
	{
		outputPath: "index.html",
		pathname: "/",
	},
	{
		outputPath: "about.html",
		pathname: "/about",
	},
	{
		outputPath: "docs/index.html",
		pathname: "/docs/",
	},
] as const;

export function renderRoute(pathname: string) {
	return renderToString(<App pathname={pathname} />);
}
