export type DeploymentModelId = "managed" | "dedicated" | "self-hosted";

export interface DeploymentModel {
	id: DeploymentModelId;
	name: string;
	tagline: string;
	boundary: string;
	operatedBy: string;
	tenancy: string;
	points: string[];
}

export const DEPLOYMENT_MODELS: DeploymentModel[] = [
	{
		id: "managed",
		name: "Managed cloud",
		tagline: "Start today on Ploy's cloud",
		boundary: "Ploy cloud",
		operatedBy: "Ploy",
		tenancy: "Shared",
		points: [
			"Sign up and deploy in minutes, upgrade in place",
			"Push to deploy from GitHub or Ploy Git",
			"Custom domains, preview URLs, and rollbacks",
		],
	},
	{
		id: "dedicated",
		name: "Dedicated",
		tagline: "Single-tenant infrastructure, operated by Ploy",
		boundary: "Ploy cloud · single-tenant",
		operatedBy: "Ploy",
		tenancy: "Your organization only",
		points: [
			"Infrastructure reserved for your organization",
			"Service-level agreement and volume pricing",
			"Custom data retention to match your policy",
			"Isolation without running the platform yourself",
		],
	},
	{
		id: "self-hosted",
		name: "Self-hosted",
		tagline: "The whole platform in your environment",
		boundary: "Your infrastructure",
		operatedBy: "Your team",
		tenancy: "Yours",
		points: [
			"Bare metal, AWS, GCP, Azure, or any container host",
			"Code, environment variables, databases, and logs stay with you",
			"Unlimited data retention: keep everything as long as you need",
			"Installation and upgrade support from our engineers",
		],
	},
];

export const PLATFORM_SERVICES = [
	"Dashboard",
	"API",
	"Builder",
	"Runtime",
	"Databases",
	"Queues",
	"Workflows",
	"Storage",
	"Sandboxes",
];
