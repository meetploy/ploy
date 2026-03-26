import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/hello")({
	server: {
		handlers: {
			GET: ({ pathname }) =>
				Response.json({
					capabilities: ["prerendered routes", "worker routes"],
					message: "hello from worker",
					pathname,
				}),
		},
	},
});
