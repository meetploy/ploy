/* eslint-disable no-unused-vars */
export enum ProjectKind {
	STATIC = "static",
	DYNAMIC = "dynamic",
}

/** Machine size of a build sandbox. Named after the Boat machine types. */
export enum BuildMachineType {
	SMALL = "small",
	DEFAULT = "default",
	LARGE = "large",
	XLARGE = "xlarge",
}

export interface BuildMachineSpec {
	label: string;
	vcpu: number;
	memoryGb: number;
	diskGb: number;
}

export const BUILD_MACHINE_SPECS: Record<BuildMachineType, BuildMachineSpec> = {
	[BuildMachineType.SMALL]: {
		label: "Small",
		vcpu: 2,
		memoryGb: 4,
		diskGb: 12,
	},
	[BuildMachineType.DEFAULT]: {
		label: "Standard",
		vcpu: 4,
		memoryGb: 8,
		diskGb: 50,
	},
	[BuildMachineType.LARGE]: {
		label: "Large",
		vcpu: 8,
		memoryGb: 16,
		diskGb: 125,
	},
	[BuildMachineType.XLARGE]: {
		label: "Extra large",
		vcpu: 16,
		memoryGb: 32,
		diskGb: 251,
	},
};

export enum BuildLogLevel {
	INFO = "info",
	ERROR = "error",
	WARNING = "warning",
}
