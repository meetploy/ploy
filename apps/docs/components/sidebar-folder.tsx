"use client";

import {
	SidebarFolder,
	SidebarFolderContent,
	SidebarFolderLink,
	SidebarFolderTrigger,
	SidebarItem,
} from "fumadocs-ui/components/layout/sidebar";
import { useTreePath } from "fumadocs-ui/contexts/tree";

import type { PageTree } from "fumadocs-core/server";
import type { ReactNode } from "react";

/**
 * Sidebar folder that collapses to a plain link when the folder only has an
 * index page. Products that are documented on a single page (databases, queues,
 * ...) still live in their own folder so they can grow sub-pages without
 * changing their URL, but an empty collapsible with a chevron would be noise.
 */
export function SidebarFolderOrItem({
	item,
	children,
}: {
	item: PageTree.Folder;
	level: number;
	children: ReactNode;
}) {
	const path = useTreePath();

	if (item.index && item.children.length === 0) {
		return (
			<SidebarItem
				href={item.index.url}
				external={item.index.external}
				icon={item.icon}
			>
				{item.name}
			</SidebarItem>
		);
	}

	return (
		<SidebarFolder defaultOpen={item.defaultOpen || path.includes(item)}>
			{item.index ? (
				<SidebarFolderLink href={item.index.url} external={item.index.external}>
					{item.icon}
					{item.name}
				</SidebarFolderLink>
			) : (
				<SidebarFolderTrigger>
					{item.icon}
					{item.name}
				</SidebarFolderTrigger>
			)}
			<SidebarFolderContent>{children}</SidebarFolderContent>
		</SidebarFolder>
	);
}
