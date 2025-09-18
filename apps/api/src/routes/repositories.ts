import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

const app = new OpenAPIHono();

const RepositorySchema = z.object({
	id: z.string(),
	name: z.string(),
	fullName: z.string(),
	description: z.string().nullable(),
	githubId: z.string(),
	isPrivate: z.boolean(),
	defaultBranch: z.string(),
	cloneUrl: z.string(),
	syncStatus: z.enum(["pending", "syncing", "completed", "failed"]),
	lastSyncAt: z.string().datetime().nullable(),
	userId: z.string(),
	status: z.enum(["active", "inactive", "deleted"]).nullable(),
	createdAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
});

const listRepositoriesRoute = createRoute({
	method: "get",
	path: "/repositories",
	summary: "List user repositories",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						repositories: z.array(RepositorySchema),
					}),
				},
			},
			description: "List of user repositories",
		},
	},
});

app.openapi(listRepositoriesRoute, async (c) => {
	// Mock repositories for now
	const repositories = [
		{
			id: "1",
			name: "awesome-docs",
			fullName: "johndoe/awesome-docs",
			description: "Comprehensive documentation for our awesome project",
			githubId: "12345",
			isPrivate: false,
			defaultBranch: "main",
			cloneUrl: "https://github.com/johndoe/awesome-docs.git",
			syncStatus: "completed" as const,
			lastSyncAt: new Date("2024-09-18T10:30:00Z").toISOString(),
			userId: "test-user-id",
			status: "active" as const,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		},
	];

	return c.json({
		repositories,
	});
});

export default app;