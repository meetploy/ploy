export interface LitestreamReplica {
	type: "s3";
	bucket: string;
	path: string;
	endpoint?: string;
	region: string;
	"access-key-id": string;
	"secret-access-key": string;
	"sync-interval": string;
	"snapshot-interval": string;
	retention: string;
	"retention-check-interval": string;
}

export interface LitestreamDatabase {
	path: string;
	replicas: LitestreamReplica[];
}

export interface LitestreamConfig {
	dbs: LitestreamDatabase[];
}

export interface DatabaseInfo {
	id: string;
	region: string;
}
