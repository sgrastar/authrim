import type { ScaleRegion } from './platform-scale-model';

/** The drawn map: one path for each region, on a plain grid of longitude and latitude. */
export interface WorldMap {
	width: number;
	height: number;
	lonMin: number;
	latMax: number;
	scale: number;
	paths: Record<string, string>;
}

export interface MapPlace {
	region: ScaleRegion;
	city: string;
	lat: number;
	lon: number;
}

/**
 * Where data placed in a region can be kept: a sample of the provider's locations, to show
 * where a region is and not to list them all. `afr` and `me` have none of their own.
 */
export const MAP_PLACES: readonly MapPlace[] = [
	{ region: 'apac', city: 'Tokyo', lat: 35.76, lon: 140.39 },
	{ region: 'apac', city: 'Osaka', lat: 34.43, lon: 135.24 },
	{ region: 'apac', city: 'Singapore', lat: 1.35, lon: 103.99 },
	{ region: 'apac', city: 'Hong Kong', lat: 22.31, lon: 113.92 },
	{ region: 'apac', city: 'Seoul', lat: 37.47, lon: 126.45 },
	{ region: 'enam', city: 'Ashburn', lat: 38.94, lon: -77.46 },
	{ region: 'enam', city: 'Newark', lat: 40.69, lon: -74.17 },
	{ region: 'enam', city: 'Atlanta', lat: 33.64, lon: -84.43 },
	{ region: 'enam', city: 'Dallas', lat: 32.9, lon: -97.04 },
	{ region: 'enam', city: 'Miami', lat: 25.79, lon: -80.29 },
	{ region: 'wnam', city: 'San Jose', lat: 37.36, lon: -121.93 },
	{ region: 'wnam', city: 'Los Angeles', lat: 33.94, lon: -118.41 },
	{ region: 'wnam', city: 'Seattle', lat: 47.45, lon: -122.31 },
	{ region: 'wnam', city: 'Denver', lat: 39.86, lon: -104.67 },
	{ region: 'weur', city: 'Amsterdam', lat: 52.31, lon: 4.77 },
	{ region: 'weur', city: 'Frankfurt', lat: 50.03, lon: 8.56 },
	{ region: 'weur', city: 'London', lat: 51.47, lon: -0.46 },
	{ region: 'weur', city: 'Paris', lat: 49.01, lon: 2.55 },
	{ region: 'weur', city: 'Stockholm', lat: 59.65, lon: 17.93 },
	{ region: 'weur', city: 'Zurich', lat: 47.46, lon: 8.55 },
	{ region: 'weur', city: 'Lisbon', lat: 38.78, lon: -9.14 },
	{ region: 'weur', city: 'Madrid', lat: 40.47, lon: -3.56 },
	{ region: 'weur', city: 'Marseille', lat: 43.44, lon: 5.21 },
	{ region: 'weur', city: 'Milan', lat: 45.63, lon: 8.73 },
	{ region: 'eeur', city: 'Warsaw', lat: 52.17, lon: 20.97 },
	{ region: 'eeur', city: 'Vienna', lat: 48.11, lon: 16.57 },
	{ region: 'eeur', city: 'Prague', lat: 50.1, lon: 14.26 },
	{ region: 'oc', city: 'Sydney', lat: -33.95, lon: 151.18 },
	{ region: 'oc', city: 'Auckland', lat: -37.01, lon: 174.79 },
	{ region: 'oc', city: 'Melbourne', lat: -37.67, lon: 144.84 },
	{ region: 'oc', city: 'Brisbane', lat: -27.38, lon: 153.12 }
];

/** Where a longitude and latitude fall on the drawn map. */
export function mapPoint(map: WorldMap, lon: number, lat: number): { x: number; y: number } {
	return { x: (lon - map.lonMin) * map.scale, y: (map.latMax - lat) * map.scale };
}
