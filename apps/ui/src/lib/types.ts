export interface Organization {
	id: string;
	createdAt: string;
	updatedAt: string;
	name: string;
	credits: string;
	plan: "free" | "pro";
	planExpiresAt: string | null;
	retentionLevel: "retain" | "none";
	status: "active" | "inactive" | "deleted" | null;
	autoTopUpEnabled: boolean;
	autoTopUpThreshold: string | null;
	autoTopUpAmount: string | null;
}

export interface Project {
	id: string;
	createdAt: string;
	updatedAt: string;
	name: string;
	organizationId: string;
	repositoryId?: string | null;
	description?: string | null;
	visibility?: "public" | "private";
	status: "active" | "inactive" | "deleted" | null;
	// Legacy fields for backward compatibility
	cachingEnabled?: boolean;
	cacheDurationSeconds?: number;
	mode?: "api-keys" | "credits" | "hybrid";
}

export interface Repository {
	id: string;
	createdAt: string;
	updatedAt: string;
	githubId: number;
	name: string;
	fullName: string;
	description: string | null;
	private: boolean;
	defaultBranch: string;
	language: string | null;
	stargazersCount: number;
	forksCount: number;
	openIssuesCount: number;
	url: string;
	cloneUrl: string;
	sshUrl: string;
	pushedAt: string | null;
	userId: string;
	status: "active" | "archived" | "deleted";
	syncEnabled: boolean;
	lastSyncAt: string | null;
}

export type User = {
	id: string;
	email: string;
	name: string | null;
} | null;

export interface ApiKey {
	id: string;
	createdAt: string;
	updatedAt: string;
	maskedToken: string;
	status: "active" | "inactive" | "deleted" | null;
	usageLimit: string | null;
	usage: string;
	description: string;
	projectId: string | null;
	iamRules?: Array<{
		id: string;
		createdAt: string;
		updatedAt: string;
		ruleType:
			| "allow_models"
			| "deny_models"
			| "allow_pricing"
			| "deny_pricing"
			| "allow_providers"
			| "deny_providers";
		ruleValue: {
			models?: string[];
			providers?: string[];
			pricingType?: "free" | "paid";
			maxInputPrice?: number;
			maxOutputPrice?: number;
		};
		status: "active" | "inactive";
	}>;
}
