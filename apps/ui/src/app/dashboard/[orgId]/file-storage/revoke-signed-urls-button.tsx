"use client";

import { useState } from "react";
import { toast } from "sonner";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@meetploy/storybook";

interface RevokeSignedUrlsButtonProps {
	orgId: string;
	fsId: string;
	fsName: string;
}

export function RevokeSignedUrlsButton({
	orgId,
	fsId,
	fsName,
}: RevokeSignedUrlsButtonProps) {
	const [open, setOpen] = useState(false);
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const canRevoke = canManageOrganization(selectedOrganization?.userRole);
	const revoke = api.useMutation(
		"post",
		"/orgs/org/{orgId}/file-storages/{fsId}/revoke-signed-urls",
	);

	const handleRevoke = async () => {
		try {
			await revoke.mutateAsync({ params: { path: { orgId, fsId } } });
			toast.success("Signed URLs revoked");
			setOpen(false);
		} catch {
			toast.error("Failed to revoke signed URLs");
		}
	};

	return (
		<>
			<Button
				variant="outline"
				size="sm"
				disabled={!canRevoke}
				title={
					canRevoke
						? undefined
						: "Only organization owners and admins can revoke signed URLs"
				}
				onClick={() => setOpen(true)}
			>
				Revoke signed URLs
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Revoke signed URLs?</DialogTitle>
						<DialogDescription>
							Every download and upload link created for{" "}
							<code className="font-mono">{fsName}</code> stops working within
							30 seconds. Files are not deleted, and new links work as before.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setOpen(false)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							disabled={revoke.isPending}
							onClick={() => void handleRevoke()}
						>
							Revoke
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
