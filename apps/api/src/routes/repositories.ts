import { OpenAPIHono } from "@hono/zod-openapi";

import { db, eq, and, desc, tables } from "@doku/db";
import { logger } from "@doku/logger";

import type { ServerTypes } from "@/vars.js";

export const repositories = new OpenAPIHono<ServerTypes>();

repositories.get("/", async (c) => {
	const user = c.get("user");
	const limitStr = c.req.query("limit") || "50";
	const offsetStr = c.req.query("offset") || "0";
	const status = c.req.query("status") as
		| "active"
		| "archived"
		| "removed"
		| undefined;

	const limit = Math.min(parseInt(limitStr, 10), 100);
	const offset = parseInt(offsetStr, 10);

	try {
		const whereCondition = status
			? and(
					eq(tables.repository.userId, user!.id),
					eq(tables.repository.status, status),
				)
			: eq(tables.repository.userId, user!.id);

		const [repositories, countResult] = await Promise.all([
			db
				.select()
				.from(tables.repository)
				.where(whereCondition)
				.orderBy(desc(tables.repository.createdAt))
				.limit(limit)
				.offset(offset),
			db.select().from(tables.repository).where(whereCondition),
		]);

		return c.json({
			repositories: repositories.map((repo) => ({
				...repo,
				createdAt: repo.createdAt.toISOString(),
				updatedAt: repo.updatedAt.toISOString(),
				pushedAt: repo.pushedAt?.toISOString() || null,
				lastSyncAt: repo.lastSyncAt?.toISOString() || null,
			})),
			total: countResult.length,
			limit,
			offset,
		});
	} catch (error) {
		logger.error(
			"Failed to list repositories",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

repositories.get("/:repositoryId", async (c) => {
	const user = c.get("user");
	const repositoryId = c.req.param("repositoryId");

	try {
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user!.id),
				),
			)
			.limit(1);

		if (!repository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		return c.json({
			...repository,
			createdAt: repository.createdAt.toISOString(),
			updatedAt: repository.updatedAt.toISOString(),
			pushedAt: repository.pushedAt?.toISOString() || null,
			lastSyncAt: repository.lastSyncAt?.toISOString() || null,
		});
	} catch (error) {
		logger.error(
			"Failed to get repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});

repositories.patch("/:repositoryId", async (c) => {
	const user = c.get("user");
	const repositoryId = c.req.param("repositoryId");
	const updateData = await c.req.json();

	try {
		// Verify repository exists and belongs to user
		const [existingRepository] = await db
			.select()
			.from(tables.repository)
			.where(
				and(
					eq(tables.repository.id, repositoryId),
					eq(tables.repository.userId, user!.id),
				),
			)
			.limit(1);

		if (!existingRepository) {
			return c.json({ error: "Repository not found" }, 404);
		}

		// Update repository
		const [updatedRepository] = await db
			.update(tables.repository)
			.set(updateData)
			.where(eq(tables.repository.id, repositoryId))
			.returning();

		return c.json({
			...updatedRepository,
			createdAt: updatedRepository.createdAt.toISOString(),
			updatedAt: updatedRepository.updatedAt.toISOString(),
			pushedAt: updatedRepository.pushedAt?.toISOString() || null,
			lastSyncAt: updatedRepository.lastSyncAt?.toISOString() || null,
		});
	} catch (error) {
		logger.error(
			"Failed to update repository",
			error instanceof Error ? error : new Error(String(error)),
		);
		return c.json({ error: "Internal server error" }, 500);
	}
});
