import type {
	InferSchemaArgs,
	ToolContext,
	ToolDefinition,
	ToolParams,
} from "@/types.js";

/**
 * Define a tool with full type inference from the JSON Schema parameters.
 *
 * The `args` parameter in `execute` is automatically typed based on the
 * `properties` and `required` fields in the schema — no manual generic needed.
 *
 * @example
 * ```ts
 * const greet = defineTool({
 *   name: "greet",
 *   description: "Greet a user",
 *   parameters: {
 *     type: "object",
 *     properties: {
 *       name: { type: "string" },
 *       excited: { type: "boolean" },
 *     },
 *     required: ["name"],
 *   },
 *   async execute(args, ctx) {
 *     // args.name: string, args.excited?: boolean
 *     return `Hello ${args.name}${args.excited ? "!" : "."}`;
 *   },
 * });
 * ```
 */
export function defineTool<const TParams extends ToolParams>(def: {
	name: string;
	description: string;
	parameters: TParams;
	execute: (
		args: InferSchemaArgs<TParams>,
		ctx: ToolContext,
	) => Promise<string>;
}): ToolDefinition<InferSchemaArgs<TParams>> {
	return def as ToolDefinition<InferSchemaArgs<TParams>>;
}
