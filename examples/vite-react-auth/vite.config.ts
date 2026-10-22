import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { ploy } from "@meetploy/vite";

export default defineConfig({
	plugins: [react(), ...ploy()],
});
