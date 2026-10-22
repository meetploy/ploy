export interface StatusDisplay {
	color: string;
	bgColor?: string;
	label: string;
	icon: string;
}

export function isDeploymentInProgress(status: string): boolean {
	return ["pending", "syncing", "building", "uploading"].includes(status);
}

export function getStatusDisplay(
	status: string,
	options?: { separateColors?: boolean },
): StatusDisplay {
	const separateColors = options?.separateColors ?? false;

	switch (status) {
		case "success":
			return {
				color: separateColors
					? "text-green-600 dark:text-green-400"
					: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
				bgColor: separateColors ? "bg-green-50 dark:bg-green-950" : undefined,
				label: "Success",
				icon: "✓",
			};
		case "failure":
			return {
				color: separateColors
					? "text-red-600 dark:text-red-400"
					: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
				bgColor: separateColors ? "bg-red-50 dark:bg-red-950" : undefined,
				label: "Failed",
				icon: "✗",
			};
		case "timeout":
			return {
				color: separateColors
					? "text-orange-600 dark:text-orange-400"
					: "bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200",
				bgColor: separateColors ? "bg-orange-50 dark:bg-orange-950" : undefined,
				label: "Timeout",
				icon: "⏱",
			};
		case "pending":
			return {
				color: separateColors
					? "text-blue-600 dark:text-blue-400"
					: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
				bgColor: separateColors ? "bg-blue-50 dark:bg-blue-950" : undefined,
				label: "Pending",
				icon: "○",
			};
		case "canceled":
			return {
				color: separateColors
					? "text-muted-foreground"
					: "bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200",
				bgColor: separateColors ? "bg-muted" : undefined,
				label: "Canceled",
				icon: "⊘",
			};
		case "syncing":
		case "building":
		case "uploading":
			return {
				color: separateColors
					? "text-yellow-600 dark:text-yellow-400"
					: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
				bgColor: separateColors ? "bg-yellow-50 dark:bg-yellow-950" : undefined,
				label: "In Progress",
				icon: "⟳",
			};
		default:
			return {
				color: separateColors
					? "text-muted-foreground"
					: "bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200",
				bgColor: separateColors ? "bg-muted" : undefined,
				label: status,
				icon: "•",
			};
	}
}
