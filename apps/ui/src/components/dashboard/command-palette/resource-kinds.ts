import {
	Archive,
	Building2,
	Database,
	FolderKanban,
	FolderOpen,
	GitBranchPlus,
	GitCommit,
	Globe,
	ListChecks,
	Zap,
} from "lucide-react";

import type { SearchResourceKind } from "@meetploy/shared";
import type { LucideIcon } from "lucide-react";

export const RESOURCE_KIND_META: Record<
	SearchResourceKind,
	{ label: string; plural: string; icon: LucideIcon }
> = {
	organization: {
		label: "Organization",
		plural: "Organizations",
		icon: Building2,
	},
	project: { label: "Project", plural: "Projects", icon: FolderKanban },
	deployment: { label: "Deployment", plural: "Deployments", icon: GitCommit },
	database: { label: "Database", plural: "Databases", icon: Database },
	queue: { label: "Queue", plural: "Queues", icon: ListChecks },
	workflow: { label: "Workflow", plural: "Workflows", icon: GitBranchPlus },
	cache: { label: "Cache", plural: "Caches", icon: Zap },
	state: { label: "State", plural: "State", icon: Archive },
	file_storage: {
		label: "File Storage",
		plural: "File Storage",
		icon: FolderOpen,
	},
	domain: { label: "Domain", plural: "Domains", icon: Globe },
	custom_domain: {
		label: "Custom Domain",
		plural: "Custom Domains",
		icon: Globe,
	},
};
