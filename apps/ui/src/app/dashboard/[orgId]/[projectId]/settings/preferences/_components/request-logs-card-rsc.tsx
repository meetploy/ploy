import Link from "next/link";

import { fetchServerData } from "@/lib/server-api";

import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

import type { RequestLogSetting } from "@/components/settings/request-log-settings";

/** Nothing until an operator lets projects turn their request logs off. */
export const RequestLogsCardRsc = async ({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId: string;
}) => {
	const setting = await fetchServerData<RequestLogSetting>(
		"GET",
		"/projects/{id}/request-log-setting",
		{ params: { path: { id: projectId } } },
	);
	if (!setting || (!setting.available && setting.requestLogs === "full")) {
		return null;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					Request Logs
					<Badge variant="secondary">
						{setting.requestLogs === "off" ? "Off" : "Full"}
					</Badge>
				</CardTitle>
				<CardDescription>
					Choose whether Ploy records the requests of this project or only
					counts them
				</CardDescription>
			</CardHeader>
			<CardContent>
				<Button
					variant="outline"
					render={
						<Link
							href={`/dashboard/${orgId}/${projectId}/settings/request-logs`}
						/>
					}
				>
					View request logs setting
				</Button>
			</CardContent>
		</Card>
	);
};
