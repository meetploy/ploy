"use client";

import { useMemo } from "react";

interface AnsiTextProps {
	children: string;
}

// ANSI color code mappings
const ANSI_COLORS: Record<string, string> = {
	// Foreground colors
	"30": "text-gray-900",
	"31": "text-red-500",
	"32": "text-green-500",
	"33": "text-yellow-500",
	"34": "text-blue-500",
	"35": "text-purple-500",
	"36": "text-cyan-500",
	"37": "text-gray-300",
	"90": "text-gray-500",
	"91": "text-red-400",
	"92": "text-green-400",
	"93": "text-yellow-400",
	"94": "text-blue-400",
	"95": "text-purple-400",
	"96": "text-cyan-400",
	"97": "text-white",
	// Background colors
	"40": "bg-gray-900",
	"41": "bg-red-500",
	"42": "bg-green-500",
	"43": "bg-yellow-500",
	"44": "bg-blue-500",
	"45": "bg-purple-500",
	"46": "bg-cyan-500",
	"47": "bg-gray-300",
	"100": "bg-gray-500",
	"101": "bg-red-400",
	"102": "bg-green-400",
	"103": "bg-yellow-400",
	"104": "bg-blue-400",
	"105": "bg-purple-400",
	"106": "bg-cyan-400",
	"107": "bg-white",
};

const ANSI_STYLES: Record<string, string> = {
	"1": "font-bold",
	"2": "opacity-50",
	"3": "italic",
	"4": "underline",
};

interface Segment {
	text: string;
	classes: string[];
}

function parseAnsi(text: string): Segment[] {
	const segments: Segment[] = [];
	// eslint-disable-next-line no-control-regex
	const regex = /\x1b\[([0-9;]+)m/g;
	let lastIndex = 0;
	let currentClasses: string[] = [];

	let match;

	while ((match = regex.exec(text)) !== null) {
		// Add text before this code
		if (match.index > lastIndex) {
			const textSegment = text.substring(lastIndex, match.index);
			if (textSegment) {
				segments.push({
					text: textSegment,
					classes: [...currentClasses],
				});
			}
		}

		// Parse the ANSI codes
		const codes = match[1]?.split(";") ?? [];
		for (const code of codes) {
			if (code === "0" || code === "") {
				// Reset
				currentClasses = [];
			} else if (ANSI_COLORS[code]) {
				currentClasses.push(ANSI_COLORS[code]);
			} else if (ANSI_STYLES[code]) {
				currentClasses.push(ANSI_STYLES[code]);
			}
		}

		lastIndex = regex.lastIndex;
	}

	// Add remaining text
	if (lastIndex < text.length) {
		segments.push({
			text: text.substring(lastIndex),
			classes: [...currentClasses],
		});
	}

	return segments;
}

export function AnsiText({ children }: AnsiTextProps) {
	const segments = useMemo(() => parseAnsi(children), [children]);

	if (segments.length === 0) {
		return children;
	}

	return (
		<>
			{segments.map((segment, i) => {
				if (segment.classes.length === 0) {
					return <span key={i}>{segment.text}</span>;
				}
				return (
					<span key={i} className={segment.classes.join(" ")}>
						{segment.text}
					</span>
				);
			})}
		</>
	);
}
