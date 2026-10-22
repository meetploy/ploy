"use client";

import { useState } from "react";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
} from "@meetploy/storybook";

import type { ReactNode } from "react";

const CONFIRMATION_WORD = "MOVE";

interface SourceMoveConfirmDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: ReactNode;
	confirmLabel: string;
	isPending: boolean;
	onConfirm: () => void;
}

export function SourceMoveConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	isPending,
	onConfirm,
}: SourceMoveConfirmDialogProps) {
	const [confirmation, setConfirmation] = useState("");

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) {
					setConfirmation("");
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<div className="space-y-2">
					<Label htmlFor="source-move-confirmation">
						Type <span className="font-mono">{CONFIRMATION_WORD}</span> to
						confirm
					</Label>
					<Input
						id="source-move-confirmation"
						value={confirmation}
						onChange={(event) => {
							setConfirmation(event.target.value);
						}}
						placeholder={CONFIRMATION_WORD}
						autoComplete="off"
					/>
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => {
							onOpenChange(false);
						}}
						disabled={isPending}
					>
						Cancel
					</Button>
					<Button
						onClick={onConfirm}
						disabled={confirmation !== CONFIRMATION_WORD || isPending}
					>
						{isPending ? "Starting…" : confirmLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
