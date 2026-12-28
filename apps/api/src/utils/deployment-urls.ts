import { z } from "@hono/zod-openapi";

import { db } from "@meetploy/db";

export const projectUrlsSchema = z.object({
	production: z.string(),
	domains: z.array(z.string()),
});

export const deploymentUrlsSchema = z.object({
	sha: z.string(),
	branch: z.string(),
	production: z.string().nullable(),
	domains: z.array(z.string()),
	protection: z.enum(["none", "previews", "all"]).openapi({
		description:
			"Which URLs need a Ploy sign-in: none, `sha` and `branch` (previews), or all of them.",
	}),
});

export type ProjectUrls = z.infer<typeof projectUrlsSchema>;
export type DeploymentUrls = z.infer<typeof deploymentUrlsSchema>;

export function toPublicUrl(host: string): string {
	const protocol = process.env.NODE_ENV === "production" ? "https" : "http";
	return `${protocol}://${host}`;
}

export function toDeploymentUrl(subdomain: string): string {
	const suffix = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
	return toPublicUrl(`${subdomain}.${suffix}`);
}

export function buildProjectUrls(
	deploymentUrl: string,
	domains: string[],
): ProjectUrls {
	return {
		production: toDeploymentUrl(deploymentUrl),
		domains: domains.map(toPublicUrl),
	};
}

export function buildDeploymentUrls(
	deployment: { url: string; sanitizedBranch: string },
	baseDeploymentUrl: string,
	options: {
		production: boolean;
		domains: string[];
		protection: DeploymentUrls["protection"];
	},
): DeploymentUrls {
	return {
		sha: toDeploymentUrl(deployment.url),
		branch: toDeploymentUrl(
			`${baseDeploymentUrl}---${deployment.sanitizedBranch}`,
		),
		production: options.production ? toDeploymentUrl(baseDeploymentUrl) : null,
		domains: options.domains.map(toPublicUrl),
		protection: options.protection,
	};
}

export async function getVerifiedDomains(
	projectId: string,
	branch?: string,
): Promise<string[]> {
	const domains = await db.query.customDomain.findMany({
		where: {
			projectId,
			verified: true,
			branch: branch === undefined ? { isNotNull: true } : branch,
		},
		columns: { domain: true },
		orderBy: { createdAt: "asc" },
	});
	return domains.map((domain) => domain.domain);
}
