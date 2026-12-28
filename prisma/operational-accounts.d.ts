export interface OperationalAdminSpec {
  roleCode: 'ADMIN';
  email: string;
  name: string;
  phone: string;
  department: null;
}

export interface OperationalPicSpec {
  roleCode: 'USER';
  email: string;
  name: string;
  department: string;
  phone: string;
}

export interface OperationalLocationSeed {
  name: string;
  code: string;
  latitude: number;
  longitude: number;
}

export interface OperationalVehicleSeed {
  plateNumber: string;
  brand: string;
  model: string;
  vehicleType: string;
  seatingCapacity: number;
  transmission: string | null;
  hubCode: string;
}

export interface OperationalDriverSeed {
  name: string;
  email: string;
  phone: string;
  licenseNumber: string;
  hubCode: string;
}

export interface OperationalMasterData {
  generatedAt: string;
  source: string;
  locations: OperationalLocationSeed[];
  vehicles: OperationalVehicleSeed[];
  drivers: OperationalDriverSeed[];
}

export declare const DEFAULT_OPERATIONAL_PASSWORD: string;
export declare const OPERATIONAL_ADMIN: OperationalAdminSpec;
export declare const OPERATIONAL_BIRO_NAMES: string[];
export declare const OPERATIONAL_DEPARTMENT_PICS: OperationalPicSpec[];
export declare const LEGACY_DEMO_DOMAINS: string[];
export declare const LEGACY_OPERATIONAL_EMAILS: string[];

export declare function toBiroSlug(name: string): string;
export declare function loadOperationalData(baseDir?: string): OperationalMasterData;
export declare function generateStrongPassword(length?: number): string;
export declare function validateOperationalPassword(password: string, label?: string): string;
export declare function resolveOperationalPassword(rawEnvValue: string | undefined, envName: string): string;
export declare function isLegacyEmail(email: string): boolean;
export declare function cleanupLegacyAccounts(prisma: unknown): Promise<Array<{ email: string; action: 'DELETED' | 'DEACTIVATED_WITH_HISTORY' }>>;
export declare function buildSeedPoolConfig(rawConnectionString: string, max?: number): {
  connectionString: string;
  max: number;
  ssl?: { rejectUnauthorized: boolean };
};
