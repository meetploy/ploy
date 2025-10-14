export interface Organization {
	id: string;
	createdAt: string;
	updatedAt: string;
	name: string;
	status: "active" | "inactive" | "deleted" | null;
}

export interface Project {
	id: string;
	createdAt: string;
	updatedAt: string;
	name: string;
	organizationId: string;
	repositoryId: string | null;
	description: string | null;
	visibility: "public" | "private";
	status: "active" | "inactive" | "deleted" | null;
	deploymentUrl: string | null;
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
