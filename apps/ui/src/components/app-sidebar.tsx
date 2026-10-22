"use client";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronUp, Settings, User2 } from "lucide-react";
import { useRouter } from "next/navigation";

import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
} from "@/components/ui/sidebar";
import { useUser } from "@/hooks/useUser";
import { clearLastUsedProjectCookiesAction } from "@/lib/actions/last-used-project";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	Tag,
} from "@meetploy/storybook";

// Menu items.
const items = [
	{
		title: "Users",
		url: "/dashboard",
		icon: User2,
	},
	{
		title: "Settings",
		url: "#",
		icon: Settings,
	},
];

export function AppSidebar() {
	const queryClient = useQueryClient();
	const router = useRouter();
	const { capture, reset } = useAnalytics();
	const { signOut } = useAuth();

	const { user, isLoading } = useUser({
		redirectTo: "/login",
		redirectWhen: "unauthenticated",
	});

	const logout = async () => {
		capture("logout_completed", { location: "app_sidebar" });
		reset();

		// Clear last used project cookies before signing out
		try {
			await clearLastUsedProjectCookiesAction();
		} catch (error) {
			console.error("Failed to clear last used project cookies:", error);
		}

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
		<Sidebar variant="floating" collapsible="icon">
			<SidebarContent>
				<SidebarGroup>
					<SidebarGroupLabel>
						Social Worker Media <Tag className="ml-2">Admin</Tag>
					</SidebarGroupLabel>
					<SidebarGroupContent>
						<SidebarMenu>
							{items.map((item) => (
								<SidebarMenuItem key={item.title}>
									<SidebarMenuButton
										render={
											<a href={item.url} className="flex items-center gap-2" />
										}
									>
										<item.icon />
										<span>{item.title}</span>
									</SidebarMenuButton>
								</SidebarMenuItem>
							))}
						</SidebarMenu>
					</SidebarGroupContent>
				</SidebarGroup>
			</SidebarContent>

			<SidebarFooter>
				<SidebarMenu>
					<SidebarMenuItem>
						<DropdownMenu>
							<DropdownMenuTrigger render={<SidebarMenuButton />}>
								<User2 /> {isLoading ? "..." : (user?.name ?? "User")}
								<ChevronUp className="ml-auto" />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="top" className="w-(--anchor-width)">
								<DropdownMenuItem onClick={() => void logout()}>
									<span>Sign out</span>
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</SidebarMenuItem>
				</SidebarMenu>
			</SidebarFooter>
		</Sidebar>
	);
}
