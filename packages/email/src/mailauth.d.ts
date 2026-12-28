declare module "mailauth/lib/dkim/verify.js" {
	export interface DkimResult {
		signingDomain?: string;
		algo?: string;
		canonBodyLengthLimited?: boolean;
		signingHeaders?: { keys: string };
		status?: {
			result: string;
			comment?: string;
			policy?: Record<string, string>;
		};
	}
	export function dkimVerify(
		raw: Buffer,
		options?: {
			minBitLength?: number;
			resolver?: (name: string, type: string) => Promise<string[][]>;
		},
	): Promise<{ headerFrom: string[]; results: DkimResult[] }>;
}
