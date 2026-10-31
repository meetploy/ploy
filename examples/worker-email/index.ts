export default {
	async fetch(request, env) {
		const url = new URL(request.url);

		// Send an email: POST /send { to, subject, text }
		if (url.pathname === "/send" && request.method === "POST") {
			const {
				to,
				subject,
				text,
			}: {
				to: string | string[];
				subject: string;
				text: string;
			} = await request.json();
			try {
				const { id } = await env.EMAIL.send({
					to,
					subject,
					text,
					html: `<p>${text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`,
				});
				return Response.json({ id });
			} catch (error) {
				if (error instanceof Error && "code" in error) {
					return Response.json(
						{ code: error.code, message: error.message },
						{ status: 400 },
					);
				}
				throw error;
			}
		}

		const readme = `# Email Example

Sends email with the Ploy Email binding (env.EMAIL). Under ploy dev every
email lands in the local inbox of the dev dashboard instead of being sent.

curl -X POST $URL/send -H 'Content-Type: application/json' \\
  -d '{"to":"jane@example.com","subject":"Hello","text":"Hi from my worker"}'

Email to support@example.ploy.email is delivered to the email() handler, which
answers every message and forwards it to the team. Try it with "Send test
email" on the dev dashboard's Email page.
`;
		return new Response(readme, {
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	},

	async email(message) {
		const subject = message.headers.get("subject") ?? "";
		if (/unsubscribe/i.test(subject)) {
			message.setReject("Unsubscribe requests are not handled here");
			return;
		}
		await message.forward("team@example.com", { "X-Forwarded-By": "worker" });
		await message.reply({
			text: `Thanks for your message "${subject}". We'll get back to you soon.`,
		});
	},
} satisfies Ploy;
