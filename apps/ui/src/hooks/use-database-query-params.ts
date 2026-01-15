"use client";

import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useCallback, useMemo } from "react";

interface UseDatabaseQueryParamsOptions<T extends { id: string }> {
	databases: T[];
}

export function useDatabaseQueryParams<T extends { id: string }>({
	databases,
}: UseDatabaseQueryParamsOptions<T>) {
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();

	const updateQueryParams = useCallback(
		(updates: Record<string, string | null>) => {
			const params = new URLSearchParams(searchParams.toString());
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					params.delete(key);
				} else {
					params.set(key, value);
				}
			}
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	// Tab state
	const tabParam = searchParams.get("tab");
	const activeTab =
		tabParam && ["query", "tables", "insights", "backups"].includes(tabParam)
			? tabParam
			: "query";

	const setActiveTab = useCallback(
		(tab: string) => {
			updateQueryParams({ tab });
		},
		[updateQueryParams],
	);

	// Database state
	const databaseIdParam = searchParams.get("db");
	const selectedDatabaseId = useMemo(() => {
		if (databases.length === 0) {
			return null;
		}
		if (databaseIdParam && databases.some((db) => db.id === databaseIdParam)) {
			return databaseIdParam;
		}
		return databases[0].id;
	}, [databases, databaseIdParam]);

	const setSelectedDatabaseId = useCallback(
		(dbId: string) => {
			// Reset table selection when changing database
			updateQueryParams({ db: dbId, table: null });
		},
		[updateQueryParams],
	);

	// Table state
	const tableParam = searchParams.get("table");
	const selectedTable = tableParam || null;

	const setSelectedTable = useCallback(
		(table: string | null) => {
			updateQueryParams({ table });
		},
		[updateQueryParams],
	);

	return {
		activeTab,
		setActiveTab,
		selectedDatabaseId,
		setSelectedDatabaseId,
		selectedTable,
		setSelectedTable,
		updateQueryParams,
	};
}
