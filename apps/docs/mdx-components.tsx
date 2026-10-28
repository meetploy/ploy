import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import defaultMdxComponents from "fumadocs-ui/mdx";

import { ThemedImage } from "@/components/themed-image";

import type { MDXComponents } from "mdx/types";

export function getMDXComponents(components?: MDXComponents): MDXComponents {
	return {
		...defaultMdxComponents,

		ThemedImage,
		pre: ({ ref: _ref, ...props }) => (
			<CodeBlock {...props}>
				{/* eslint-disable-next-line @typescript-eslint/no-unsafe-member-access */}
				<Pre>{props.children}</Pre>
			</CodeBlock>
		),
		...components,
	};
}
