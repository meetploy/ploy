import { connect, createServer, type Server, type Socket } from "node:net";

/**
 * A TCP proxy in front of Redis, so a test can take Redis away from the
 * broker (and only the broker) without touching the shared Redis itself.
 * `start()` brings it back on the same port.
 */
export async function startRedisProxy(targetPort: number) {
	const sockets = new Set<Socket>();
	const server: Server = createServer((client) => {
		const upstream = connect(targetPort, "127.0.0.1");
		sockets.add(client);
		sockets.add(upstream);
		client.pipe(upstream).pipe(client);
		const close = () => {
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
		};
		client.on("error", close);
		upstream.on("error", close);
		client.on("close", close);
		upstream.on("close", close);
	});
	const listen = async (port: number) =>
		await new Promise<void>((resolve) =>
			server.listen(port, "127.0.0.1", resolve),
		);
	await listen(0);
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("No proxy port");
	}
	const { port } = address;
	return {
		port,
		start: async () => await listen(port),
		async stop() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				for (const socket of sockets) {
					socket.destroy();
				}
				sockets.clear();
			});
		},
	};
}
