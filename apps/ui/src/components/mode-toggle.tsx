import { CheckIcon, ComputerIcon, MoonIcon, SunIcon } from "lucide-react";
import { useTheme } from "next-themes";

import { useHasMounted } from "@/hooks/useHasMounted";

import {
	Button,
	cn,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@meetploy/storybook";

const themeOptions = [
	{ value: "light", label: "Light", icon: SunIcon },
	{ value: "dark", label: "Dark", icon: MoonIcon },
	{ value: "system", label: "System (default)", icon: ComputerIcon },
] as const;

export function ModeToggle({ className }: { className?: string }) {
	const hasMounted = useHasMounted();
	const { theme, setTheme } = useTheme();

	if (!hasMounted) {
		return (
			<Button variant="ghost" size="icon" className={cn("size-9", className)} />
		);
	}

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon"
						className={cn("size-9", className)}
					/>
				}
			>
				<SunIcon className="size-5 rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
				<MoonIcon className="absolute size-5 rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
				<span className="sr-only">Toggle theme</span>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{themeOptions.map(({ value, label, icon: Icon }) => (
					<DropdownMenuItem
						key={value}
						onClick={() => {
							setTheme(value);
						}}
					>
						<Icon className="mr-2 size-4" />
						<span>{label}</span>
						{theme === value && <CheckIcon className="ml-auto size-4" />}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
