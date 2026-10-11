"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";

import { Button, cn } from "@meetploy/storybook";

interface CopyButtonProps {
	value: string;
	label?: string;
	className?: string;
	/** Shown in the toast, e.g. "Push command". */
	description?: string;
}

export function CopyButton({
	value,
	label = "Copy",
	className,
	description,
}: CopyButtonProps) {
	const [copied, setCopied] = useState(false);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
			setTimeout(() => {
				setCopied(false);
			}, 2000);
			toast({
				title: "Copied to clipboard",
				description: description
					? `${description} has been copied to your clipboard.`
					: undefined,
				duration: 3000,
			});
		} catch {
			toast({
				title: "Copy failed",
				description: "Could not copy to clipboard. Please try again.",
				variant: "destructive",
				duration: 3000,
			});
		}
	};

	return (
		<Button
			type="button"
			variant="ghost"
			size="icon"
			aria-label={label}
			title={label}
			className={cn("h-8 w-8 shrink-0", className)}
			onClick={() => void copy()}
		>
			{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
		</Button>
	);
}
