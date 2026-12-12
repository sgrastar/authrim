export function readMigrationSource(directory: string | URL, filename: string): string;
export function readRenderedMigrationSql(directory: string | URL, filename: string): string;
export function listMigrationSourceFiles(directory: string | URL): string[];
export function listMigrationsAfterFreshBaseline(directory: string | URL, baseline: string): string[];
export function listCurrentStreamFiles(directory: string | URL): string[];
export function readCurrentStreamSql(directory: string | URL): string[];
