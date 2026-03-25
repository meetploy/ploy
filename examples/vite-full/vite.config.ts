import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	define: {
		__PLOY_MOCK_SERVER_URL__: JSON.stringify(
			process.env.PLOY_MOCK_SERVER_URL ?? "",
		),
	},
	plugins: [react(), tailwindcss(), cloudflare()],
});
