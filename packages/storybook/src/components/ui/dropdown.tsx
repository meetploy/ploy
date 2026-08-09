"use client";

import { Check, ChevronDown } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./dropdown-menu";

export interface DropdownSeparator {
	type: "separator";
}

export interface DropdownLabel {
	type: "label";
	label: string;
}

export interface DropdownActionItem {
	type: "item";
	label: string;
	subtitle?: string;
	icon?: React.ComponentType<{ className?: string }>;
	onClick?: () => void;
	href?: string;
	external?: boolean;
	selected?: boolean;
	variant?: "default" | "destructive";
	disabled?: boolean;
}

export interface DropdownOption {
	type: "option";
	value: string;
	label: string;
	subtitle?: string;
	icon?: React.ComponentType<{ className?: string }>;
	disabled?: boolean;
}

export type DropdownItem =
	| DropdownSeparator
	| DropdownLabel
	| DropdownActionItem
	| DropdownOption;

export interface DropdownProps {
	items: DropdownItem[];
	/** Custom trigger element */
	children?: React.ReactElement;
	/** Label for built-in trigger */
	triggerLabel?: string;
	/** Placeholder text when no value selected */
	placeholder?: string;
	/** Icon for built-in trigger */
	triggerIcon?: React.ComponentType<{ className?: string }>;
	/** Current selected value (for option items) */
	value?: string;
	/** Callback when value changes (for option items) */
	onValueChange?: (value: string) => void;
	/** Content alignment */
	align?: "start" | "center" | "end";
	/** Content side */
	side?: "top" | "right" | "bottom" | "left";
	/** Width behavior */
	width?: "trigger" | "auto" | number;
	/** Additional trigger classes */
	triggerClassName?: string;
	/** Additional content classes */
	contentClassName?: string;
}

const triggerStyles = cn(
	"flex items-center justify-between gap-2 rounded-none border border-border bg-transparent px-3 py-2 text-xs font-semibold uppercase tracking-widest transition-colors",
	"hover:bg-muted focus:outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 data-popup-open:bg-muted",
);

export function Dropdown({
	items,
	children,
	triggerLabel,
	placeholder = "Select...",
	triggerIcon: TriggerIcon,
	value,
	onValueChange,
	align = "start",
	side = "bottom",
	width = "auto",
	triggerClassName,
	contentClassName,
}: DropdownProps) {
	const selectedOption = React.useMemo(() => {
		if (value === undefined) {
			return null;
		}
		return items.find(
			(item): item is DropdownOption =>
				item.type === "option" && item.value === value,
		);
	}, [items, value]);

	const displayLabel = selectedOption?.label ?? triggerLabel ?? placeholder;
	const DisplayIcon = selectedOption?.icon ?? TriggerIcon;

	const handleItemClick = React.useCallback(
		(item: DropdownActionItem | DropdownOption) => {
			if (item.type === "option" && onValueChange) {
				onValueChange(item.value);
			} else if (item.type === "item" && item.onClick) {
				item.onClick();
			}
		},
		[onValueChange],
	);

	const renderItem = React.useCallback(
		(item: DropdownItem, index: number) => {
			if (item.type === "separator") {
				return <DropdownMenuSeparator key={`separator-${String(index)}`} />;
			}

			if (item.type === "label") {
				return (
					<DropdownMenuLabel key={`label-${String(index)}`}>
						{item.label}
					</DropdownMenuLabel>
				);
			}

			const Icon = item.icon;
			const isSelected =
				item.type === "option" ? item.value === value : item.selected;
			const isDestructive =
				item.type === "item" && item.variant === "destructive";

			const content = (
				<>
					{Icon ? (
						<Icon className="size-3.5 shrink-0" />
					) : isSelected ? (
						<Check className="size-3.5 shrink-0" />
					) : (
						<span className="w-3.5 shrink-0" />
					)}

					<div className="min-w-0 flex-1">
						<div className="truncate">{item.label}</div>
						{item.subtitle && (
							<div className="truncate text-[0.625rem] font-normal normal-case tracking-normal text-muted-foreground">
								{item.subtitle}
							</div>
						)}
					</div>

					{Icon && isSelected && <Check className="size-3.5 shrink-0" />}
				</>
			);

			if (item.type === "item" && item.href) {
				return (
					<DropdownMenuItem
						key={`item-${String(index)}`}
						variant={isDestructive ? "destructive" : "default"}
						disabled={item.disabled}
						render={
							<a
								href={item.href}
								target={item.external ? "_blank" : undefined}
								rel={item.external ? "noopener noreferrer" : undefined}
							/>
						}
					>
						{content}
					</DropdownMenuItem>
				);
			}

			return (
				<DropdownMenuItem
					key={`item-${String(index)}`}
					variant={isDestructive ? "destructive" : "default"}
					disabled={item.disabled}
					onClick={() => {
						handleItemClick(item);
					}}
				>
					{content}
				</DropdownMenuItem>
			);
		},
		[value, handleItemClick],
	);

	const widthStyle = React.useMemo(() => {
		if (typeof width === "number") {
			return { width: `${String(width)}px` };
		}
		return undefined;
	}, [width]);

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					children ?? (
						<button className={cn(triggerStyles, triggerClassName)}>
							<span className="flex items-center gap-2">
								{DisplayIcon && <DisplayIcon className="size-3.5" />}
								<span className="truncate">{displayLabel}</span>
							</span>
							<ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 data-popup-open:rotate-180" />
						</button>
					)
				}
			/>

			<DropdownMenuContent
				align={align}
				side={side}
				sideOffset={8}
				className={cn(width === "auto" && "w-auto", contentClassName)}
				style={widthStyle}
			>
				{items.map(renderItem)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
