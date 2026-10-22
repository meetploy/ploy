"use client";

import {
	Check,
	ChevronLeft,
	ChevronRight,
	Copy,
	Plus,
	Search,
	Ticket,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Badge,
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

type Status = "all" | "used" | "unused";

const PAGE_SIZE = 25;
const MAX_BULK = 50;

const STATUS_LABELS: Record<Status, string> = {
	all: "All codes",
	unused: "Available",
	used: "Redeemed",
};

const numberFormatter = new Intl.NumberFormat("en-US");

function formatDateTime(value: string) {
	return new Date(value).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function CopyButton({ value, label }: { value: string; label: string }) {
	const [copied, setCopied] = useState(false);

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		} catch {
			toast.error("Could not copy to the clipboard");
		}
	};

	return (
		<Button
			variant="ghost"
			size="sm"
			className="h-7 w-7 p-0"
			aria-label={label}
			onClick={() => void handleCopy()}
		>
			{copied ? (
				<Check className="h-3.5 w-3.5" />
			) : (
				<Copy className="h-3.5 w-3.5" />
			)}
		</Button>
	);
}

function StatCard({ label, value }: { label: string; value: number }) {
	return (
		<Card>
			<CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
				<CardTitle className="text-muted-foreground text-sm font-medium">
					{label}
				</CardTitle>
				<Ticket className="text-muted-foreground h-4 w-4" />
			</CardHeader>
			<CardContent>
				<p className="text-3xl font-semibold tabular-nums">
					{numberFormatter.format(value)}
				</p>
			</CardContent>
		</Card>
	);
}

export function InviteCodesClient() {
	const api = useApi();

	const [searchInput, setSearchInput] = useState("");
	const [search, setSearch] = useState("");
	const [status, setStatus] = useState<Status>("all");
	const [page, setPage] = useState(0);
	const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const [dialogOpen, setDialogOpen] = useState(false);
	const [customCode, setCustomCode] = useState("");
	const [description, setDescription] = useState("");
	const [count, setCount] = useState(1);
	const [lastCreated, setLastCreated] = useState<string[]>([]);

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/admin/invite-codes",
		{
			params: {
				query: {
					limit: String(PAGE_SIZE),
					offset: String(page * PAGE_SIZE),
					status,
					...(search ? { search } : {}),
				},
			},
		},
	);

	const createCodes = api.useMutation("post", "/admin/invite-codes", {
		onSuccess: async (result) => {
			const codes = result.inviteCodes.map((inviteCode) => inviteCode.code);
			setLastCreated(codes);
			setDialogOpen(false);
			setCustomCode("");
			setDescription("");
			setCount(1);
			setPage(0);
			toast.success(
				codes.length === 1
					? `Created invite code ${codes[0]}`
					: `Created ${codes.length} invite codes`,
			);
			await refetch();
		},
	});

	const handleSearchChange = (value: string) => {
		setSearchInput(value);
		if (debounceRef.current) {
			clearTimeout(debounceRef.current);
		}
		debounceRef.current = setTimeout(() => {
			setSearch(value);
			setPage(0);
		}, 300);
	};

	const handleCreate = () => {
		const trimmedCode = customCode.trim();
		const trimmedDescription = description.trim();

		createCodes.mutate({
			body: {
				...(trimmedCode ? { code: trimmedCode } : { count }),
				...(trimmedDescription ? { description: trimmedDescription } : {}),
			},
		});
	};

	const total = data?.total ?? 0;
	const hasNextPage = (page + 1) * PAGE_SIZE < total;

	return (
		<div className="flex flex-col gap-6">
			<div className="grid gap-4 sm:grid-cols-3">
				<StatCard label="Total" value={data?.stats.total ?? 0} />
				<StatCard label="Available" value={data?.stats.unused ?? 0} />
				<StatCard label="Redeemed" value={data?.stats.used ?? 0} />
			</div>

			{lastCreated.length > 0 ? (
				<div className="border-border bg-muted/40 flex flex-col gap-3 rounded-lg border px-4 py-3">
					<div className="flex items-center justify-between gap-3">
						<p className="text-sm font-medium">
							Just created {lastCreated.length}{" "}
							{lastCreated.length === 1 ? "code" : "codes"}
						</p>
						<div className="flex items-center gap-1">
							<CopyButton
								value={lastCreated.join("\n")}
								label="Copy all new codes"
							/>
							<Button
								variant="ghost"
								size="sm"
								className="text-muted-foreground text-xs"
								onClick={() => setLastCreated([])}
							>
								Dismiss
							</Button>
						</div>
					</div>
					<div className="flex flex-wrap gap-2">
						{lastCreated.map((code) => (
							<code
								key={code}
								className="bg-background rounded border px-2 py-1 font-mono text-xs"
							>
								{code}
							</code>
						))}
					</div>
				</div>
			) : null}

			<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<div className="flex flex-1 flex-col gap-3 sm:max-w-xl sm:flex-row">
					<Input
						value={searchInput}
						leftIcon={Search}
						placeholder="Search by code or description"
						onChange={(event) => handleSearchChange(event.target.value)}
					/>
					<Select
						value={status}
						onValueChange={(value) => {
							setStatus(value as Status);
							setPage(0);
						}}
					>
						<SelectTrigger className="sm:w-44">
							<SelectValue>{STATUS_LABELS[status]}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{(Object.keys(STATUS_LABELS) as Status[]).map((value) => (
								<SelectItem key={value} value={value}>
									{STATUS_LABELS[value]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>

				<Button className="gap-2" onClick={() => setDialogOpen(true)}>
					<Plus className="h-4 w-4" />
					Create codes
				</Button>
			</div>

			{isLoading ? (
				<div className="flex flex-col gap-2">
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
					<Skeleton className="h-12 w-full" />
				</div>
			) : error || !data ? (
				<p className="text-muted-foreground text-sm">
					Could not load invite codes.
				</p>
			) : (
				<>
					<div className="rounded-lg border">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Code</TableHead>
									<TableHead>Description</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Redeemed by</TableHead>
									<TableHead>Created</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{data.inviteCodes.length === 0 ? (
									<TableRow>
										<TableCell
											colSpan={5}
											className="text-muted-foreground py-10 text-center text-sm"
										>
											No invite codes match this filter.
										</TableCell>
									</TableRow>
								) : (
									data.inviteCodes.map((inviteCode) => (
										<TableRow key={inviteCode.id}>
											<TableCell>
												<div className="flex items-center gap-1">
													<span className="font-mono text-sm">
														{inviteCode.code}
													</span>
													<CopyButton
														value={inviteCode.code}
														label={`Copy ${inviteCode.code}`}
													/>
												</div>
											</TableCell>
											<TableCell className="text-muted-foreground max-w-xs truncate text-sm">
												{inviteCode.description ?? "—"}
											</TableCell>
											<TableCell>
												{inviteCode.used ? (
													<Badge variant="secondary">Redeemed</Badge>
												) : (
													<Badge variant="outline">Available</Badge>
												)}
											</TableCell>
											<TableCell className="text-sm">
												{inviteCode.usedBy ? (
													<div className="flex flex-col">
														<span>{inviteCode.usedBy.email}</span>
														{inviteCode.usedAt ? (
															<span className="text-muted-foreground text-xs">
																{formatDateTime(inviteCode.usedAt)}
															</span>
														) : null}
													</div>
												) : (
													<span className="text-muted-foreground">—</span>
												)}
											</TableCell>
											<TableCell className="text-muted-foreground text-sm">
												{formatDateTime(inviteCode.createdAt)}
											</TableCell>
										</TableRow>
									))
								)}
							</TableBody>
						</Table>
					</div>

					<div className="flex items-center justify-between">
						<p className="text-muted-foreground text-sm">
							{total === 0
								? "No codes"
								: `Showing ${page * PAGE_SIZE + 1}–${Math.min(
										(page + 1) * PAGE_SIZE,
										total,
									)} of ${numberFormatter.format(total)}`}
						</p>
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={page === 0}
								onClick={() => setPage((current) => Math.max(0, current - 1))}
							>
								<ChevronLeft className="h-4 w-4" />
								Previous
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={!hasNextPage}
								onClick={() => setPage((current) => current + 1)}
							>
								Next
								<ChevronRight className="h-4 w-4" />
							</Button>
						</div>
					</div>
				</>
			)}

			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Create invite codes</DialogTitle>
						<DialogDescription>
							Leave the code blank to generate random 8-digit codes. Set your
							own code to hand out something memorable.
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-4">
						<div className="flex flex-col gap-2">
							<Label htmlFor="invite-code">Custom code (optional)</Label>
							<Input
								id="invite-code"
								value={customCode}
								placeholder="LAUNCH2026"
								autoComplete="off"
								onChange={(event) => setCustomCode(event.target.value)}
							/>
						</div>

						<div className="flex flex-col gap-2">
							<Label htmlFor="invite-description">Description (optional)</Label>
							<Input
								id="invite-description"
								value={description}
								placeholder="Conference handout"
								onChange={(event) => setDescription(event.target.value)}
							/>
						</div>

						<div className="flex flex-col gap-2">
							<Label htmlFor="invite-count">How many</Label>
							<Input
								id="invite-count"
								type="number"
								min={1}
								max={MAX_BULK}
								value={count}
								disabled={customCode.trim().length > 0}
								onChange={(event) =>
									setCount(
										Math.min(
											MAX_BULK,
											Math.max(1, parseInt(event.target.value, 10) || 1),
										),
									)
								}
							/>
							<p className="text-muted-foreground text-xs">
								{customCode.trim()
									? "A custom code creates a single invite."
									: `Up to ${MAX_BULK} at a time.`}
							</p>
						</div>
					</div>

					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setDialogOpen(false)}
							disabled={createCodes.isPending}
						>
							Cancel
						</Button>
						<Button onClick={handleCreate} disabled={createCodes.isPending}>
							{createCodes.isPending ? "Creating…" : "Create"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
