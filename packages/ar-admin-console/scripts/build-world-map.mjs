/**
 * Draws the world map of the Scale page once, ahead of time.
 *
 * The outlines of the countries never change, so the page does not need a map library or the
 * 1.1 MB source file: this turns the source into one SVG path for each region and writes it to
 * src/lib/pages/platform-scale/world-map.json, which the page loads when it shows the map.
 *
 * Source: Natural Earth, Admin 0 countries at 1:110m (public domain), as GeoJSON with the
 * properties CONTINENT and NAME.
 *
 *   node scripts/build-world-map.mjs <path to the GeoJSON>
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const source = process.argv[2];
if (!source) {
	console.error('usage: node scripts/build-world-map.mjs <path to the GeoJSON>');
	process.exit(1);
}

/** A plain grid of longitude and latitude, 1000 wide, without the empty polar ends. */
const WIDTH = 1000;
const LON_MIN = -180;
const LAT_MAX = 84;
const LAT_MIN = -57;
const SCALE = WIDTH / 360;
const HEIGHT = Math.round((LAT_MAX - LAT_MIN) * SCALE);

/** North America is two regions; the line between them. */
const WEST_OF = -100;

const MIDDLE_EAST = [
	'Saudi Arabia',
	'United Arab Emirates',
	'Qatar',
	'Kuwait',
	'Bahrain',
	'Oman',
	'Yemen',
	'Iraq',
	'Iran',
	'Israel',
	'Jordan',
	'Lebanon',
	'Syria',
	'Palestine'
];
const EASTERN_EUROPE = [
	'Albania',
	'Austria',
	'Belarus',
	'Bosnia and Herz.',
	'Bulgaria',
	'Croatia',
	'Czechia',
	'Estonia',
	'Greece',
	'Hungary',
	'Latvia',
	'Lithuania',
	'Moldova',
	'Montenegro',
	'North Macedonia',
	'Poland',
	'Romania',
	'Russia',
	'Serbia',
	'Slovakia',
	'Slovenia',
	'Ukraine'
];
/** Places without a region of their own are drawn with the one that serves them. */
const BY_CONTINENT = {
	Asia: 'apac',
	Europe: 'weur',
	Africa: 'afr',
	Oceania: 'oc',
	'South America': 'enam'
};
const REGIONS = ['apac', 'enam', 'wnam', 'weur', 'eeur', 'oc', 'afr', 'me'];

/** The part of a ring on one side of a line of longitude (Sutherland–Hodgman). */
function clip(ring, keep, at) {
	const out = [];
	for (let i = 0; i < ring.length; i++) {
		const a = ring[i];
		const b = ring[(i + 1) % ring.length];
		const cross = () => [at, a[1] + ((b[1] - a[1]) * (at - a[0])) / (b[0] - a[0])];
		if (keep(a)) {
			out.push(a);
			if (!keep(b)) out.push(cross());
		} else if (keep(b)) out.push(cross());
	}
	return out;
}

/** One ring as a closed path, a point for each tenth of a unit at most. */
function path(ring) {
	const points = [];
	for (const [lon, lat] of ring) {
		const x = Math.round((lon - LON_MIN) * SCALE * 10) / 10;
		const y = Math.round((LAT_MAX - Math.max(LAT_MIN, Math.min(LAT_MAX, lat))) * SCALE * 10) / 10;
		const last = points.at(-1);
		if (!last || last[0] !== x || last[1] !== y) points.push([x, y]);
	}
	if (points.length > 1 && points[0].join() === points.at(-1).join()) points.pop();
	// Too small to see.
	if (points.length < 3) return '';
	return `M${points.map((point) => point.join(' ')).join('L')}Z`;
}

const geo = JSON.parse(await readFile(resolve(source), 'utf8'));
const paths = Object.fromEntries(REGIONS.map((region) => [region, '']));

for (const feature of geo.features) {
	const { CONTINENT: continent, NAME: name } = feature.properties;
	if (continent === 'Antarctica' || !feature.geometry) continue;
	const polygons =
		feature.geometry.type === 'Polygon'
			? [feature.geometry.coordinates]
			: feature.geometry.coordinates;
	for (const polygon of polygons) {
		for (const ring of polygon) {
			// GeoJSON repeats the first point at the end.
			const open = ring.slice(0, -1);
			if (continent === 'North America') {
				paths.wnam += path(clip(open, (point) => point[0] < WEST_OF, WEST_OF));
				paths.enam += path(clip(open, (point) => point[0] >= WEST_OF, WEST_OF));
				continue;
			}
			const region = MIDDLE_EAST.includes(name)
				? 'me'
				: EASTERN_EUROPE.includes(name)
					? 'eeur'
					: (BY_CONTINENT[continent] ?? 'apac');
			paths[region] += path(open);
		}
	}
}

const target = resolve(import.meta.dirname, '../src/lib/pages/platform-scale/world-map.json');
const map = { width: WIDTH, height: HEIGHT, lonMin: LON_MIN, latMax: LAT_MAX, scale: SCALE, paths };
await writeFile(target, `${JSON.stringify(map, null, '\t')}\n`);
console.log(`world map: ${target} (${JSON.stringify(map).length} bytes)`);
