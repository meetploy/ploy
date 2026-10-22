"use client";

import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useCallback, useMemo, useEffect, useRef } from "react";

const VALID_TABS = [
	"insights",
	"query",
	"tables",
	"backups",
	"settings",
] as const;
const DEFAULT_TAB = "insights";

interface UseDatabaseQueryParamsOptions<T extends { id: string }> {
	databases: T[];
}

export function useDatabaseQueryParams<T extends { id: string }>({
	databases,
}: UseDatabaseQueryParamsOptions<T>) {
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const hasInitialized = useRef(false);

	const updateQueryParams = useCallback(
		(updates: Record<string, string | null>, replace = false) => {
			const params = new URLSearchParams(searchParams.toString());
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					params.delete(key);
				} else {
					params.set(key, value);
				}
			}
			const url = `${pathname}?${params.toString()}`;
			if (replace) {
				router.replace(url, { scroll: false });
			} else {
				router.push(url, { scroll: false });
			}
		},
		[searchParams, router, pathname],
	);

	// Tab state
	const tabParam = searchParams.get("tab");
	const activeTab =
		tabParam && VALID_TABS.includes(tabParam as (typeof VALID_TABS)[number])
			? tabParam
			: DEFAULT_TAB;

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

	// Initialize missing query params with replaceHistory on first load
	useEffect(() => {
		if (hasInitialized.current || databases.length === 0) {
			return;
		}
		hasInitialized.current = true;

		const updates: Record<string, string> = {};

		// Set default tab if not present or invalid
		if (
			!tabParam ||
			!VALID_TABS.includes(tabParam as (typeof VALID_TABS)[number])
		) {
			updates.tab = DEFAULT_TAB;
		}

		// Set default database if not present or invalid
		if (
			!databaseIdParam ||
			!databases.some((db) => db.id === databaseIdParam)
		) {
			updates.db = databases[0].id;
		}

		if (Object.keys(updates).length > 0) {
			updateQueryParams(updates, true);
		}
	}, [databases, tabParam, databaseIdParam, updateQueryParams]);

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
