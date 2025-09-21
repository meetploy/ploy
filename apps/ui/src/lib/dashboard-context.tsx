import { createContext, useContext, type ReactNode } from "react";

import type { Organization, Project } from "@/lib/types";

interface DashboardContextType {
	selectedOrganization: Organization | null;
	selectedProject: Project | null;
}

const DashboardContext = createContext<DashboardContextType | undefined>(
	undefined,
);

export const useDashboardContext = () => {
	const context = useContext(DashboardContext);
	if (!context) {
		throw new Error(
			"useDashboardContext must be used within DashboardProvider",
		);
	}
	return context;
};

interface DashboardProviderProps {
	children: ReactNode;
	selectedOrganization: Organization | null;
	selectedProject: Project | null;
}

export const DashboardProvider = ({
	children,
	selectedOrganization,
	selectedProject,
}: DashboardProviderProps) => {
	return (
		<DashboardContext.Provider
			value={{
				selectedOrganization,
				selectedProject,
			}}
		>
			{children}
		</DashboardContext.Provider>
	);
};

export { DashboardContext };
export type { DashboardContextType };
