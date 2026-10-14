import { ImageResponse } from "next/og";

import { featureData } from "./_data/features";

export const alt = "Ploy Feature";
export const size = {
	width: 1200,
	height: 630,
};
export const contentType = "image/png";

interface IconConfig {
	color: string;
	icon: React.ReactNode;
}

function getIconForFeature(slug: string, fallbackColor: string): IconConfig {
	const configs: Record<string, IconConfig> = {
		"auto-deploys": {
			color: "#10b981",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#10b981"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<line x1="6" x2="6" y1="3" y2="15" />
					<circle cx="18" cy="6" r="3" />
					<circle cx="6" cy="18" r="3" />
					<path d="M18 9a9 9 0 0 1-9 9" />
				</svg>
			),
		},
		workers: {
			color: "#f97316",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#f97316"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
					<path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
					<path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
					<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
				</svg>
			),
		},
		"static-sites": {
			color: "#3b82f6",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#3b82f6"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="m18 16 4-4-4-4" />
					<path d="m6 8-4 4 4 4" />
					<path d="m14.5 4-5 16" />
				</svg>
			),
		},
		database: {
			color: "#a855f7",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#a855f7"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<ellipse cx="12" cy="5" rx="9" ry="3" />
					<path d="M3 5V19A9 3 0 0 0 21 19V5" />
					<path d="M3 12A9 3 0 0 0 21 12" />
				</svg>
			),
		},
		queues: {
			color: "#f59e0b",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#f59e0b"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect x="3" y="5" width="6" height="6" rx="1" />
					<path d="m3 17 2 2 4-4" />
					<path d="M13 6h8" />
					<path d="M13 12h8" />
					<path d="M13 18h8" />
				</svg>
			),
		},
		workflows: {
			color: "#ec4899",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#ec4899"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<rect width="8" height="8" x="3" y="3" rx="2" />
					<path d="M7 11v4a2 2 0 0 0 2 2h4" />
					<rect width="8" height="8" x="13" y="13" rx="2" />
				</svg>
			),
		},
		ai: {
			color: "#06b6d4",
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke="#06b6d4"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M12 8V4H8" />
					<rect width="16" height="12" x="4" y="8" rx="2" />
					<path d="M2 14h2" />
					<path d="M20 14h2" />
					<path d="M15 13v2" />
					<path d="M9 13v2" />
				</svg>
			),
		},
	};

	return (
		configs[slug] || {
			color: fallbackColor,
			icon: (
				<svg
					width="48"
					height="48"
					viewBox="0 0 24 24"
					fill="none"
					stroke={fallbackColor}
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
					<path d="M5 3v4" />
					<path d="M19 17v4" />
					<path d="M3 5h4" />
					<path d="M17 19h4" />
				</svg>
			),
		}
	);
}

export default async function Image({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const feature = featureData[slug];

	if (!feature) {
		return new ImageResponse(
			(
				<div
					style={{
						width: "100%",
						height: "100%",
						display: "flex",
						backgroundColor: "#000",
					}}
				/>
			),
			{ ...size },
		);
	}

	const { color, icon } = getIconForFeature(slug, feature.hex);

	return new ImageResponse(
		(
			<div
				style={{
					width: "100%",
					height: "100%",
					display: "flex",
					flexDirection: "column",
					backgroundColor: "#09090b",
					padding: "60px",
				}}
			>
				{/* Header with Logo */}
				<div
					style={{
						display: "flex",
						alignItems: "center",
						marginBottom: "40px",
					}}
				>
					<svg
						fill="none"
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 218 232"
						width="48"
						height="51"
					>
						<path
							d="M218 59.4686c0-4.1697-2.351-7.9813-6.071-9.8441L119.973 3.58361s2.926 3.32316 2.926 7.01529V218.833c0 4.081-2.926 7.016-2.926 7.016l15.24-7.468c2.964-2.232 7.187-7.443 7.438-16.006.293-9.976.61-84.847.732-121.0353.487-3.6678 4.096-11.0032 14.63-11.0032 10.535 0 29.262 5.1348 37.309 7.7022 2.439.7336 7.608 4.1812 8.779 12.1036 1.17 7.9223.975 59.0507.731 83.6247 0 2.445.137 7.069 6.653 7.069 6.515 0 6.515-7.069 6.515-7.069V59.4686Z"
							fill="white"
						/>
						<path
							d="M149.235 86.323c0-5.5921 5.132-9.7668 10.589-8.6132l31.457 6.6495c4.061.8585 6.967 4.4207 6.967 8.5824v81.9253c0 5.868 5.121 9.169 5.121 9.169l-51.9-12.658c-1.311-.32-2.234-1.498-2.234-2.852V86.323ZM99.7535 1.15076c7.2925-3.60996 15.8305 1.71119 15.8305 9.86634V220.983c0 8.155-8.538 13.476-15.8305 9.866L6.11596 184.496C2.37105 182.642 0 178.818 0 174.63v-17.868l49.7128 19.865c4.0474 1.617 8.4447-1.372 8.4449-5.741 0-2.66-1.6975-5.022-4.2142-5.863L0 146.992v-14.305l40.2756 7.708c3.9656.759 7.6405-2.289 7.6405-6.337 0-3.286-2.4628-6.048-5.7195-6.413L0 122.917V108.48l78.5181-3.014c4.1532-.16 7.4381-3.582 7.4383-7.7498 0-4.6256-4.0122-8.2229-8.5964-7.7073L0 98.7098V82.4399l53.447-17.8738c2.3764-.7948 3.9791-3.0254 3.9792-5.5374 0-4.0961-4.0978-6.9185-7.9106-5.4486L0 72.6695V57.3696c.0000304-4.1878 2.37107-8.0125 6.11596-9.8664L99.7535 1.15076Z"
							fill="white"
						/>
					</svg>
					<span
						style={{
							marginLeft: "16px",
							fontSize: "36px",
							fontWeight: 700,
							color: "white",
						}}
					>
						Ploy
					</span>
				</div>

				{/* Main Content */}
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						flex: 1,
						justifyContent: "center",
					}}
				>
					{/* Icon badge */}
					<div
						style={{
							display: "flex",
							width: "80px",
							height: "80px",
							borderRadius: "16px",
							backgroundColor: "#27272a",
							border: `1px solid ${color}33`,
							alignItems: "center",
							justifyContent: "center",
							marginBottom: "32px",
						}}
					>
						{icon}
					</div>

					{/* Title */}
					<h1
						style={{
							fontSize: "72px",
							fontWeight: 700,
							color: "white",
							margin: 0,
							marginBottom: "16px",
							lineHeight: 1.1,
						}}
					>
						{feature.title}
					</h1>

					{/* Tagline */}
					<p
						style={{
							fontSize: "32px",
							color: "#a1a1aa",
							margin: 0,
						}}
					>
						{feature.tagline}
					</p>
				</div>

				{/* Footer */}
				<div
					style={{
						display: "flex",
						justifyContent: "flex-end",
					}}
				>
					<span
						style={{
							fontSize: "24px",
							color: "#71717a",
						}}
					>
						meetploy.com
					</span>
				</div>
			</div>
		),
		{ ...size },
	);
}
