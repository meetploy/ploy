/**
 * Workflow handler builder with typed inputs/outputs and enhanced step context.
 */

import type {
	WorkflowConfig,
	WorkflowDefinition,
	WorkflowHandlerFn,
	EnhancedWorkflowContext,
	EnhancedWorkflowStep,
	DurationString,
} from "./types.js";
import type {
	WorkflowContext,
	WorkflowStep,
	WorkflowHandlerConfig,
	WorkflowHandlers,
} from "@meetploy/types";
import type { z } from "zod";

/**
 * Parse a duration string to milliseconds.
 */
function parseDuration(duration: number | DurationString): number {
	if (typeof duration === "number") {
		return duration;
	}

	const match = duration.match(/^(\d+)(s|m|h)$/);
	if (!match) {
		throw new Error(
			`Invalid duration format: ${duration}. Use number or "Ns", "Nm", "Nh".`,
		);
	}

	const [, valueStr, unit] = match;
	const value = parseInt(valueStr, 10);

	switch (unit) {
		case "s":
			return value * 1000;
		case "m":
			return value * 60 * 1000;
		case "h":
			return value * 60 * 60 * 1000;
		default:
			throw new Error(`Unknown duration unit: ${unit}`);
	}
}

/**
 * Create an enhanced workflow step from the base step interface.
 */
function createEnhancedStep(baseStep: WorkflowStep): EnhancedWorkflowStep {
	return {
		run: async <T>(
			name: string,
			fn: () => T | Promise<T>,
			opts?: { retries?: number | false; timeout?: number; input?: unknown },
		): Promise<T> => {
			return await baseStep.run(name, fn, opts);
		},

		sleep: async (duration: number | DurationString): Promise<void> => {
			const ms = parseDuration(duration);
			await baseStep.sleep(ms);
		},

		parallel: async <T extends readonly (() => Promise<unknown>)[]>(
			name: string,
			fns: T,
		): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> => {
			return await baseStep.run(name, async () => {
				const results = await Promise.all(fns.map((fn) => fn()));
				return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
			});
		},
	};
}

/**
 * Build workflow handlers from registered workflow definitions.
 */
export function buildWorkflowHandlers<TEnv>(
	workflows: Map<string, WorkflowDefinition>,
): WorkflowHandlers<TEnv> {
	const handlers: Record<string, WorkflowHandlerConfig<TEnv>> = {};

	for (const [name, { config, handler }] of workflows) {
		handlers[name] = {
			handler: async (ctx: WorkflowContext<TEnv>): Promise<unknown> => {
				// Validate input
				const inputResult = config.input.safeParse(ctx.input);
				if (!inputResult.success) {
					throw new Error(
						`Workflow input validation failed: ${inputResult.error.message}`,
					);
				}

				// Create enhanced step
				const enhancedStep = createEnhancedStep(ctx.step);

				// Generate execution ID (in real impl, this comes from CF)
				const executionId = crypto.randomUUID();

				// Create enhanced context
				const enhancedCtx: EnhancedWorkflowContext<TEnv, unknown> = {
					input: inputResult.data,
					env: ctx.env,
					executionId,
					step: enhancedStep,
					log: (message: string, data?: unknown) => {
						// eslint-disable-next-line no-console
						console.log(
							`[Workflow:${name}:${executionId.slice(0, 8)}] ${message}`,
							data ?? "",
						);
					},
				};

				// Execute handler
				const result = await handler(enhancedCtx);

				// Validate output
				const outputResult = config.output.safeParse(result);
				if (!outputResult.success) {
					throw new Error(
						`Workflow output validation failed: ${outputResult.error.message}`,
					);
				}

				return outputResult.data;
			},

			// Forward user's onError hook — wraps with enhanced context
			onError: config.onError
				? async (error: Error, ctx: WorkflowContext<TEnv>) => {
						const enhancedStep = createEnhancedStep(ctx.step);
						const executionId = crypto.randomUUID();
						const enhancedCtx: EnhancedWorkflowContext<TEnv, unknown> = {
							input: ctx.input,
							env: ctx.env,
							executionId,
							step: enhancedStep,
							log: (message: string, data?: unknown) => {
								// eslint-disable-next-line no-console
								console.log(
									`[Workflow:${name}:${executionId.slice(0, 8)}] ${message}`,
									data ?? "",
								);
							},
						};
						await config.onError!(
							error,
							enhancedCtx as EnhancedWorkflowContext<unknown, unknown>,
						);
					}
				: undefined,
		};
	}

	return handlers;
}

/**
 * Helper type for workflow handler registration.
 */
export interface RegisterWorkflowHandler<
	TEnv,
	TInput extends z.ZodType,
	TOutput extends z.ZodType,
> {
	config: WorkflowConfig<TInput, TOutput>;
	handler: WorkflowHandlerFn<TEnv, z.infer<TInput>, z.infer<TOutput>>;
}
