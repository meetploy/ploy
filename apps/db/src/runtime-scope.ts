export function applyRuntimeDatabaseScope<
	T extends { databaseId: string; organizationId?: string },
>(request: T, scope: { organizationId: string; databaseId: string }): T {
	return {
		...request,
		databaseId: scope.databaseId,
		organizationId: scope.organizationId,
	};
}
