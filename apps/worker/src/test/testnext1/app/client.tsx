"use client";

export default function ClientTest() {
	return (
		<div>
			This is a client component.
			<li className="tracking-[-.01em]">
				public env: <code>{process.env.NEXT_PUBLIC_TEST_ENV_VAR || "-"}</code>{" "}
				<br />
			</li>
			<li className="tracking-[-.01em]">
				server env: <code>{process.env.TEST_ENV_VAR || "-"}</code> (&lt;- should
				be empty)
			</li>
		</div>
	);
}
