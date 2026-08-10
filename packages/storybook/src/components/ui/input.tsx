"use client";

import { Input as InputPrimitive } from "@base-ui/react/input";
import * as React from "react";

import { cn } from "@/lib/utils";

export interface InputProps
	extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
	label?: string;
	error?: string;
	leftIcon?: React.ElementType;
	rightContent?: React.ReactNode;
	inputSize?: "sm" | "md" | "lg";
}

const sizes = {
	sm: "h-9 text-xs",
	md: "h-10 text-sm",
	lg: "h-11 text-base",
};

function Input({
	className,
	label,
	error,
	leftIcon: LeftIcon,
	rightContent,
	inputSize = "md",
	"aria-invalid": ariaInvalid,
	...props
}: InputProps) {
	const invalid =
		Boolean(error) ||
		(ariaInvalid !== undefined &&
			ariaInvalid !== false &&
			ariaInvalid !== "false");

	return (
		<div className="w-full">
			{label && (
				<label className="mb-2 block text-xs font-semibold uppercase tracking-widest text-muted-foreground">
					{label}
				</label>
			)}

			<div
				className={cn(
					"flex items-center gap-2 border border-transparent border-b-input bg-transparent transition-[color,border-color] focus-within:border-b-ring",
					invalid && "border-b-destructive focus-within:border-b-destructive",
					className,
				)}
			>
				{LeftIcon && (
					<LeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
				)}

				<InputPrimitive
					data-slot="input"
					aria-invalid={invalid || undefined}
					className={cn(
						"w-full min-w-0 flex-1 border-0 bg-transparent px-0 py-1 outline-none placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
						"file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground",
						sizes[inputSize],
					)}
					{...props}
				/>

				{rightContent && <div className="shrink-0">{rightContent}</div>}
			</div>

			{error && <p className="mt-2 text-xs text-destructive">{error}</p>}
		</div>
	);
}

export { Input };
