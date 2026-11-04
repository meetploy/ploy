import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import {
	BOAT_RECIPE_MAINTENANCE_ACTIONS,
	parseBoatRecipeMaintenanceRequest,
} from "@meetploy/shared";

import {
	performRecipeMaintenance,
	readRecipeMaintenance,
	recipeMaintenanceView,
} from "./boat-recipe-maintenance-store.js";
import { BoatRecipeError } from "./boat-recipe.js";

import type { MaintenanceOperation } from "./boat-recipe-maintenance-store.js";
import type { BoatApi } from "@boatdev/sdk";

export function createBoatRecipeMaintenanceRoutes(options: {
	api: () => BoatApi;
	operationView: (row: MaintenanceOperation) => unknown;
}) {
	const routes = new Hono();
	const owner = (
		organizationId: unknown,
		projectId: unknown,
		operationId: unknown,
	) => {
		if (
			![organizationId, projectId, operationId].every(
				(value) =>
					typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value),
			)
		) {
			throw new HTTPException(400, { message: "Invalid maintenance scope" });
		}
		return {
			organizationId: organizationId as string,
			projectId: projectId as string,
			operationId: operationId as string,
		};
	};
	routes.get("/:operationId/maintenance", async (c) => {
		try {
			const scope = owner(
				c.req.query("organizationId"),
				c.req.query("projectId"),
				c.req.param("operationId"),
			);
			const row = await readRecipeMaintenance(scope);
			c.header("Cache-Control", "no-store");
			return c.json(
				{
					operation: options.operationView(row),
					maintenance: recipeMaintenanceView(row),
				},
				200,
			);
		} catch (error) {
			if (error instanceof HTTPException) {
				throw error;
			}
			throw new HTTPException(409, {
				message: "Recipe maintenance scope unavailable",
			});
		}
	});
	for (const action of BOAT_RECIPE_MAINTENANCE_ACTIONS) {
		routes.post(`/:operationId/${action}`, async (c) => {
			if (process.env.SANDBOX_PROVIDER !== "boat") {
				throw new HTTPException(409, {
					message: "Native maintenance requires Boat",
				});
			}
			let input;
			try {
				input = parseBoatRecipeMaintenanceRequest(
					await c.req.json(),
					action,
					true,
				);
			} catch {
				throw new HTTPException(400, {
					message: "Invalid strict maintenance request",
				});
			}
			const scope = owner(
				input.organizationId,
				input.projectId,
				c.req.param("operationId"),
			);
			if (input.confirmation !== scope.projectId) {
				throw new HTTPException(400, {
					message: "Confirm exact maintenance project",
				});
			}
			try {
				// No SDK constructor until all row/scope/CAS/lease gates have succeeded in the service.
				const result = await performRecipeMaintenance(
					options.api,
					scope,
					input,
					action,
				);
				c.header("Cache-Control", "no-store");
				return c.json(
					{
						operation: options.operationView(result.row),
						maintenance: result.maintenance,
					},
					200,
				);
			} catch (error) {
				const code =
					error instanceof BoatRecipeError
						? error.code
						: "boat_recipe_maintenance_uncertain";
				throw new HTTPException(409, {
					message: [
						"boat_recipe_maintenance_conflict",
						"boat_recipe_maintenance_not_found",
						"boat_recipe_maintenance_lease_lost",
						"boat_recipe_maintenance_uncertain",
						"boat_recipe_account_credentials_present",
						"boat_recipe_artifacts_not_staged",
					].includes(code)
						? code
						: "boat_recipe_maintenance_uncertain",
				});
			}
		});
	}
	return routes;
}
