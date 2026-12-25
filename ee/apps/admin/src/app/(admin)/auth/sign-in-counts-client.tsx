"use client";

import { useApi } from "@/lib/fetch-client";

import {
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

const numberFormatter = new Intl.NumberFormat("en-US");

function NumberCell({ value }: { value: number }) {
	return (
		<TableCell className="text-right tabular-nums">
			{numberFormatter.format(value)}
		</TableCell>
	);
}

function CountsTable({
	columns,
	empty,
	children,
}: {
	columns: string[];
	/** Shown instead of the rows when there are none. */
	empty: string | null;
	children: React.ReactNode;
}) {
	return (
		<div className="border-border bg-card overflow-x-auto rounded-lg border">
			<Table>
				<TableHeader>
					<TableRow>
						{columns.map((column, index) => (
							<TableHead
								key={column}
								className={index === 0 ? undefined : "text-right"}
							>
								{column}
							</TableHead>
						))}
					</TableRow>
				</TableHeader>
				<TableBody>
					{empty ? (
						<TableRow>
							<TableCell
								colSpan={columns.length}
								className="text-muted-foreground h-24 text-center"
							>
								{empty}
							</TableCell>
						</TableRow>
					) : (
						children
					)}
				</TableBody>
			</Table>
		</div>
	);
}

export function SignInCountsClient() {
	const api = useApi();
	const { data, isLoading, error } = api.useQuery(
		"get",
		"/admin/auth/sign-in-counts",
	);

	if (isLoading) {
		return <Skeleton className="h-48 w-full" />;
	}
	if (error || !data) {
		return (
			<p className="text-muted-foreground text-sm">
				Could not load the sign-in counts.
			</p>
		);
	}
	return (
		<div className="flex flex-col gap-4">
			<CountsTable
				columns={[
					"Project",
					"Success",
					"Wrong password",
					"Unknown email",
					"Refused",
					"Failed addresses",
					"Failed emails",
				]}
				empty={
					data.projects.length === 0
						? "No password sign-ins in the last 24 hours."
						: null
				}
			>
				{data.projects.map((project) => (
					<TableRow key={project.projectId}>
						<TableCell>
							<div className="font-medium">
								{project.projectName ?? project.projectId}
							</div>
							<div className="text-muted-foreground text-xs">
								{project.organizationName}
							</div>
						</TableCell>
						<NumberCell value={project.success} />
						<NumberCell value={project.wrongPassword} />
						<NumberCell value={project.unknownEmail} />
						<NumberCell value={project.refused} />
						<NumberCell value={project.failedAddresses} />
						<NumberCell value={project.failedEmails} />
					</TableRow>
				))}
			</CountsTable>
			<CountsTable
				columns={["Address (hashed)", "Failed sign-ins", "Projects"]}
				empty={
					data.addresses.length === 0
						? "No failed sign-ins in the last 24 hours."
						: null
				}
			>
				{data.addresses.map((entry) => (
					<TableRow key={entry.address}>
						<TableCell className="font-mono text-sm">
							{entry.address.slice(0, 12)}
						</TableCell>
						<NumberCell value={entry.failures} />
						<NumberCell value={entry.projects} />
					</TableRow>
				))}
			</CountsTable>
		</div>
	);
}
