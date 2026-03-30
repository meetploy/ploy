export interface LitestreamReplica {
	url: string;
	"sync-interval": string;
	"snapshot-interval": string;
	retention: string;
	"retention-check-interval": string;
}

export interface LitestreamDatabase {
	dir: string;
	pattern: string;
	recursive: boolean;
	watch: boolean;
	replica: LitestreamReplica;
}

export interface LitestreamConfig {
	dbs: LitestreamDatabase[];
}
