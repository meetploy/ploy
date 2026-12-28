"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Building2,
	LayoutDashboard,
	LogOut,
	Mail,
	ServerCog,
	ShieldCheck,
	Ticket,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

import { useAuth } from "@/lib/auth-client";

import { Button, cn } from "@meetploy/storybook";

import type { ReactNode } from "react";

interface NavItem {
	href: string;
	label: string;
	icon: typeof LayoutDashboard;
	exact?: boolean;
}

const NAV_ITEMS: NavItem[] = [
	{ href: "/", label: "Overview", icon: LayoutDashboard, exact: true },
	{ href: "/organizations", label: "Organizations", icon: Building2 },
	{ href: "/invite-codes", label: "Invite codes", icon: Ticket },
	{ href: "/email", label: "Email access", icon: Mail },
	{ href: "/auth", label: "Auth", icon: ShieldCheck },
	{ href: "/processes", label: "Processes", icon: ServerCog },
];

interface AdminShellProps {
	children: ReactNode;
	email: string;
}

export function AdminShell({ children, email }: AdminShellProps) {
	const pathname = usePathname();
	const router = useRouter();
	const queryClient = useQueryClient();
	const { signOut } = useAuth();

	const handleSignOut = async () => {
		await signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push("/login");
				},
			},
		});
	};

	return (
		<div className="flex min-h-screen flex-col md:flex-row">
			<aside className="flex shrink-0 flex-col border-b border-border bg-sidebar text-sidebar-foreground md:h-screen md:w-64 md:sticky md:top-0 md:border-r md:border-b-0">
				<div className="flex items-center gap-2 border-b border-sidebar-border px-4 py-4">
					<div className="flex h-8 w-8 items-center justify-center rounded-md bg-sidebar-primary text-sidebar-primary-foreground text-sm font-semibold">
						P
					</div>
					<div className="flex flex-col">
						<span className="text-sm leading-tight font-semibold">Ploy</span>
						<span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
							Admin
						</span>
					</div>
				</div>

				<nav className="flex flex-1 flex-col gap-1 p-3">
					{NAV_ITEMS.map((item) => {
						const isActive = item.exact
							? pathname === item.href
							: pathname.startsWith(item.href);
						const Icon = item.icon;

						return (
							<Link
								prefetch={true}
								key={item.href}
								href={item.href}
								className={cn(
									"flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors",
									isActive
										? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
										: "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
								)}
							>
								<Icon className="h-4 w-4" />
								<span>{item.label}</span>
							</Link>
						);
					})}
				</nav>

				<div className="flex flex-col gap-2 border-t border-sidebar-border p-3">
					<p
						className="truncate px-1 text-xs text-muted-foreground"
						title={email}
					>
						{email}
					</p>
					<Button
						variant="ghost"
						size="sm"
						className="w-full justify-start gap-2 text-xs text-muted-foreground"
						onClick={handleSignOut}
					>
						<LogOut className="h-3.5 w-3.5" />
						<span>Sign out</span>
					</Button>
				</div>
			</aside>

			<main className="min-w-0 flex-1">{children}</main>
		</div>
	);
}
