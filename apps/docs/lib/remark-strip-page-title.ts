interface Root {
	children: { type: string; depth?: number }[];
}

/**
 * Content files open with a `# Title` line, which reads well on its own and in
 * git. The page layout already renders the frontmatter title as the h1, so the
 * leading heading is dropped here: every page keeps exactly one h1, and the
 * markdown version does not repeat its title.
 */
export function remarkStripPageTitle() {
	return (tree: Root) => {
		const index = tree.children.findIndex((node) => node.type === "heading");
		const first = tree.children[index];
		if (first?.depth === 1) {
			tree.children.splice(index, 1);
		}
	};
}
