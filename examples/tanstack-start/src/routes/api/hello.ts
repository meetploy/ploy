import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/hello")({
	server: {
		handlers: {
			GET: async () =>
				Response.json({
					capabilities: ["prerendered routes", "worker runtime"],
					message: "hello from tanstack start",
				}),
		},
	},
});
