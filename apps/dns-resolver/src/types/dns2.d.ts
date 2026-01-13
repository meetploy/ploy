declare module "dns2" {
	export interface DnsQuestion {
		name: string;
		type: number;
		class: number;
	}

	export interface DnsAnswer {
		name: string;
		type: number;
		class: number;
		ttl: number;
		data: unknown;
	}

	export interface DnsHeader {
		id: number;
		qr: number;
		opcode: number;
		aa: number;
		tc: number;
		rd: number;
		ra: number;
		z: number;
		rcode: number;
		qdcount: number;
		ancount: number;
		nscount: number;
		arcount: number;
	}

	export interface DnsPacket {
		header: DnsHeader;
		questions?: DnsQuestion[];
		answers?: DnsAnswer[];
		authorities?: DnsAnswer[];
		additionals?: DnsAnswer[];
	}

	export interface DnsServerOptions {
		udp?: boolean;
		tcp?: boolean;
		handle: (
			request: DnsPacket,
			send: (response: DnsPacket) => void,
			rinfo?: { address: string; port: number },
		) => void | Promise<void>;
	}

	export interface DnsServer {
		listen: (options: { udp?: number; tcp?: number }) => void;
		close: (callback?: () => void) => void;
		on: (
			event: "listening" | "error" | "close",
			callback: (err?: Error) => void,
		) => void;
	}

	export const Packet: {
		createResponseFromRequest: (request: DnsPacket) => DnsPacket;
		RCODE: {
			NOERROR: number;
			FORMERR: number;
			SERVFAIL: number;
			NXDOMAIN: number;
			NOTIMP: number;
			REFUSED: number;
		};
	};

	export function createServer(options: DnsServerOptions): DnsServer;
	export function createUDPServer(options: DnsServerOptions): DnsServer;
	export function createTCPServer(options: DnsServerOptions): DnsServer;

	const dns2: {
		Packet: typeof Packet;
		createServer: typeof createServer;
		createUDPServer: typeof createUDPServer;
		createTCPServer: typeof createTCPServer;
		DnsPacket: DnsPacket;
	};

	export default dns2;
}
