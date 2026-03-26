"use client";

import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

// ============================================================================
// Types
// ============================================================================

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

// ============================================================================
// Styles
// ============================================================================

const glassContainerStyles = cn(
	"relative overflow-hidden",
	"dark:bg-[#1a1a1a] bg-white",
	"border dark:border-white/[0.08] border-gray-200",
	"backdrop-blur-xl",
	"dark:shadow-[0_8px_32px_rgba(0,0,0,0.4)] shadow-[0_2px_8px_rgba(0,0,0,0.04)]",
);

const triggerStyles = cn(
	"flex items-center justify-between gap-2",
	"px-3 py-2 rounded-lg text-sm",
	"transition-colors duration-200",
	glassContainerStyles,
	"hover:dark:border-white/[0.15] hover:border-gray-300",
	"focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:dark:border-white/[0.15] focus:border-gray-300",
	"data-[state=open]:dark:border-white/[0.15] data-[state=open]:border-gray-300",
);

const contentStyles = cn(
	"z-50 min-w-[8rem] p-1 rounded-xl",
	glassContainerStyles,
	"data-[state=open]:animate-in data-[state=closed]:animate-out",
	"data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
	"data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
	"data-[side=bottom]:slide-in-from-top-2",
	"data-[side=left]:slide-in-from-right-2",
	"data-[side=right]:slide-in-from-left-2",
	"data-[side=top]:slide-in-from-bottom-2",
);

const itemStyles = cn(
	"relative flex items-center gap-3",
	"px-3 py-2 rounded-lg text-sm cursor-pointer",
	"outline-none select-none",
	"transition-colors duration-150",
	"dark:text-gray-200 text-gray-700",
	"dark:hover:bg-white/[0.06] hover:bg-gray-100",
	"dark:focus:bg-white/[0.08] focus:bg-gray-100",
	"data-[disabled]:opacity-50 data-[disabled]:pointer-events-none",
);

const destructiveItemStyles = cn(
	"dark:text-red-400 text-red-600",
	"dark:hover:bg-red-500/10 hover:bg-red-50",
	"dark:focus:bg-red-500/15 focus:bg-red-100",
);

const labelStyles = cn(
	"px-3 py-2 text-xs font-medium",
	"dark:text-gray-500 text-gray-400",
	"select-none",
);

const separatorStyles = cn(
	"h-px my-1 -mx-1",
	"dark:bg-white/[0.08] bg-gray-200",
);

// ============================================================================
// Component
// ============================================================================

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
	// Find selected option label for display
	const selectedOption = React.useMemo(() => {
		if (value === undefined) {
			return null;
		}
		const option = items.find(
			(item): item is DropdownOption =>
				item.type === "option" && item.value === value,
		);
		return option;
	}, [items, value]);

	const displayLabel = selectedOption?.label ?? triggerLabel ?? placeholder;
	const DisplayIcon = selectedOption?.icon ?? TriggerIcon;

	// Handle item selection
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

	// Render individual items
	const renderItem = React.useCallback(
		(item: DropdownItem, index: number) => {
			if (item.type === "separator") {
				return (
					<DropdownMenuPrimitive.Separator
						key={`separator-${String(index)}`}
						className={separatorStyles}
					/>
				);
			}

			if (item.type === "label") {
				return (
					<DropdownMenuPrimitive.Label
						key={`label-${String(index)}`}
						className={labelStyles}
					>
						{item.label}
					</DropdownMenuPrimitive.Label>
				);
			}

			const Icon = item.icon;
			const isSelected =
				item.type === "option" ? item.value === value : item.selected;
			const isDestructive =
				item.type === "item" && item.variant === "destructive";

			const content = (
				<>
					{/* Icon or checkmark space */}
					{Icon ? (
						<Icon className="w-4 h-4 shrink-0" />
					) : isSelected ? (
						<Check className="w-4 h-4 shrink-0 text-blue-500" />
					) : (
						<span className="w-4 shrink-0" />
					)}

					{/* Label and subtitle */}
					<div className="flex-1 min-w-0">
						<div className="truncate">{item.label}</div>
						{item.subtitle && (
							<div className="text-xs dark:text-gray-500 text-gray-400 truncate">
								{item.subtitle}
							</div>
						)}
					</div>

					{/* Selected indicator when icon is present */}
					{Icon && isSelected && (
						<Check className="w-4 h-4 shrink-0 text-blue-500" />
					)}
				</>
			);

			// Handle link items
			if (item.type === "item" && item.href) {
				return (
					<DropdownMenuPrimitive.Item
						key={`item-${String(index)}`}
						className={cn(itemStyles, isDestructive && destructiveItemStyles)}
						disabled={item.disabled}
						asChild
					>
						<a
							href={item.href}
							target={item.external ? "_blank" : undefined}
							rel={item.external ? "noopener noreferrer" : undefined}
						>
							{content}
						</a>
					</DropdownMenuPrimitive.Item>
				);
			}

			return (
				<DropdownMenuPrimitive.Item
					key={`item-${String(index)}`}
					className={cn(itemStyles, isDestructive && destructiveItemStyles)}
					disabled={item.type === "item" ? item.disabled : item.disabled}
					onSelect={() => {
						handleItemClick(item);
					}}
				>
					{content}
				</DropdownMenuPrimitive.Item>
			);
		},
		[value, handleItemClick],
	);

	// Width style for content
	const widthStyle = React.useMemo(() => {
		if (width === "auto") {
			return undefined;
		}
		if (width === "trigger") {
			return { minWidth: "var(--radix-dropdown-menu-trigger-width)" };
		}
		return { width: `${String(width)}px` };
	}, [width]);

	return (
		<DropdownMenuPrimitive.Root>
			<DropdownMenuPrimitive.Trigger asChild>
				{children ?? (
					<button className={cn(triggerStyles, triggerClassName)}>
						{/* Gradient overlay */}
						<div className="absolute inset-0 pointer-events-none">
							<div
								className="absolute inset-0 dark:opacity-100 opacity-0"
								style={{
									background:
										"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
								}}
							/>
							<div
								className="absolute inset-0 opacity-100 dark:opacity-0"
								style={{
									background:
										"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
								}}
							/>
						</div>

						{/* Content */}
						<span className="relative z-10 flex items-center gap-2 dark:text-white text-gray-900">
							{DisplayIcon && <DisplayIcon className="w-4 h-4" />}
							<span className="truncate">{displayLabel}</span>
						</span>
						<ChevronDown className="relative z-10 w-4 h-4 shrink-0 dark:text-gray-400 text-gray-500 transition-transform duration-200 data-[state=open]:rotate-180" />
					</button>
				)}
			</DropdownMenuPrimitive.Trigger>

			<DropdownMenuPrimitive.Portal>
				<DropdownMenuPrimitive.Content
					align={align}
					side={side}
					sideOffset={8}
					className={cn(contentStyles, contentClassName)}
					style={widthStyle}
				>
					{/* Gradient overlay */}
					<div className="absolute inset-0 pointer-events-none">
						<div
							className="absolute inset-0 dark:opacity-100 opacity-0"
							style={{
								background:
									"radial-gradient(circle at top left, rgba(255, 255, 255, 0.08) 0%, transparent 50%)",
							}}
						/>
						<div
							className="absolute inset-0 opacity-100 dark:opacity-0"
							style={{
								background:
									"radial-gradient(circle at top left, rgba(0, 0, 0, 0.06) 0%, transparent 50%)",
							}}
						/>
					</div>

					{/* Items */}
					<div className="relative z-10">{items.map(renderItem)}</div>
				</DropdownMenuPrimitive.Content>
			</DropdownMenuPrimitive.Portal>
		</DropdownMenuPrimitive.Root>
	);
}
