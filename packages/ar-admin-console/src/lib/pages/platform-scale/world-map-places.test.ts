import { describe, expect, it } from 'vitest';
import { SCALE_REGIONS } from './platform-scale-model';
import map from './world-map.json';
import { MAP_PLACES, mapPoint } from './world-map-places';

describe('world map', () => {
	it('has an outline for every region', () => {
		expect(Object.keys(map.paths).sort()).toEqual([...SCALE_REGIONS].sort());
		for (const region of SCALE_REGIONS) expect(map.paths[region]).toMatch(/^M[\d. ML-]+Z/);
	});

	it('puts every place inside the drawing', () => {
		for (const place of MAP_PLACES) {
			const { x, y } = mapPoint(map, place.lon, place.lat);
			expect(x).toBeGreaterThan(0);
			expect(x).toBeLessThan(map.width);
			expect(y).toBeGreaterThan(0);
			expect(y).toBeLessThan(map.height);
		}
	});

	it('puts a place where its longitude and latitude are', () => {
		// Greenwich on the equator: half way across, 84 degrees down from the top.
		const { x, y } = mapPoint(map, 0, 0);
		expect(x).toBeCloseTo(500);
		expect(y).toBeCloseTo((84 * 1000) / 360);
	});

	it('marks places only in regions that hold data themselves', () => {
		const regions = new Set(MAP_PLACES.map((place) => place.region));
		expect([...regions].sort()).toEqual(['apac', 'eeur', 'enam', 'oc', 'weur', 'wnam']);
	});
});
