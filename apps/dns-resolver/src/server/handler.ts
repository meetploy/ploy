import dns2, { type DnsPacket, type DnsServer } from "dns2";

import { resolveDnsQuery } from "@/resolver/index.js";

import { logger } from "@meetploy/logger";

const { Packet } = dns2;

let udpServer: DnsServer | null = null;
let tcpServer: DnsServer | null = null;

export async function startDnsServers(port: number): Promise<void> {
	const handleQuery = async (
		request: DnsPacket,
		send: (response: DnsPacket) => void,
	) => {
		const question = request.questions?.[0];
		if (!question) {
			const response = Packet.createResponseFromRequest(request);
			send(response);
			return;
		}

		const { name, type } = question;

		logger.debug("DNS query received", { name, type, protocol: "udp/tcp" });

		try {
			const response = await resolveDnsQuery(request, (req) =>
				Packet.createResponseFromRequest(req),
			);
			send(response);
		} catch (error) {
			logger.error("DNS query failed", { name, type, error });
			const nxResponse = Packet.createResponseFromRequest(request);
			nxResponse.header.rcode = Packet.RCODE.SERVFAIL;
			send(nxResponse);
		}
	};

	// Create UDP server
	udpServer = dns2.createServer({
		udp: true,
		handle: handleQuery,
	});

	// Create TCP server
	tcpServer = dns2.createServer({
		tcp: true,
		handle: handleQuery,
	});

	// Start both servers
	await Promise.all([
		new Promise<void>((resolve, reject) => {
			udpServer!.on("listening", () => {
				logger.info("UDP DNS server listening", { port });
				resolve();
			});
			udpServer!.on("error", reject);
			udpServer!.listen({ udp: port });
		}),
		new Promise<void>((resolve, reject) => {
			tcpServer!.on("listening", () => {
				logger.info("TCP DNS server listening", { port });
				resolve();
			});
			tcpServer!.on("error", reject);
			tcpServer!.listen({ tcp: port });
		}),
	]);
}

export async function stopDnsServers(): Promise<void> {
	const stopPromises: Promise<void>[] = [];

	if (udpServer) {
		stopPromises.push(
			new Promise((resolve) => {
				udpServer!.close(() => {
					logger.info("UDP DNS server stopped");
					resolve();
				});
			}),
		);
	}

	if (tcpServer) {
		stopPromises.push(
			new Promise((resolve) => {
				tcpServer!.close(() => {
					logger.info("TCP DNS server stopped");
					resolve();
				});
			}),
		);
	}

	await Promise.all(stopPromises);
	udpServer = null;
	tcpServer = null;
}
