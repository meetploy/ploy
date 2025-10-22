import type {
	Organization as DbOrganization,
	Project as DbProject,
	Repository as DbRepository,
	User as DbUser,
} from "@ploy/db";

type SerializeDate<T> = T extends Date
	? string
	: T extends object
		? { [K in keyof T]: SerializeDate<T[K]> }
		: T;

export type Organization = SerializeDate<DbOrganization>;
export type Project = SerializeDate<DbProject>;
export type Repository = SerializeDate<DbRepository>;
export type User = SerializeDate<DbUser> & { hasOrganization: boolean };
