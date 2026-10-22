import { z } from "zod";

import type { tables } from "./index.js";
import type { InferSelectModel } from "drizzle-orm";

export const errorDetails = z.object({
	statusCode: z.number(),
	statusText: z.string(),
	responseText: z.string(),
});

export const toolFunction = z.object({
	name: z.string(),
	description: z.string().optional(),
	parameters: z.record(z.string(), z.any()).optional(),
});

export const tool = z.object({
	type: z.literal("function"),
	function: toolFunction,
});

export const toolChoice = z.union([
	z.literal("none"),
	z.literal("auto"),
	z.literal("required"),
	z.object({
		type: z.literal("function"),
		function: z.object({
			name: z.string(),
		}),
	}),
]);

export const toolCall = z.object({
	id: z.string(),
	type: z.literal("function"),
	function: z.object({
		name: z.string(),
		arguments: z.string(),
	}),
});

export const tools = z.array(tool);
export const toolResults = z.array(toolCall);

export type User = InferSelectModel<typeof tables.user>;
export type Organization = InferSelectModel<typeof tables.organization>;
export type Project = InferSelectModel<typeof tables.project>;
export type Repository = InferSelectModel<typeof tables.repository>;
export type Deployment = InferSelectModel<typeof tables.deployment>;
export type Account = InferSelectModel<typeof tables.account>;
export type Database = InferSelectModel<typeof tables.database>;
export type StorageGroup = InferSelectModel<typeof tables.storageGroup>;
export type StorageGroupReplica = InferSelectModel<
	typeof tables.storageGroupReplica
>;
export type DatabasePlacement = InferSelectModel<
	typeof tables.databasePlacement
>;
