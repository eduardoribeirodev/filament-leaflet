import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import pointOnFeature from '@turf/point-on-feature';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import { buildGeometryTiles } from './build-geometry-tiles.mjs';
import { simplifyFeatureCollections } from './simplify-geometry.mjs';
import { simplifyRing } from './simplify-ring.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const normalize = (value) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function geometryBounds(features) {
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    let shiftedWest = Infinity, shiftedEast = -Infinity;
    const visit = (coordinates) => {
        if (typeof coordinates?.[0] === 'number') {
            const [lng, lat] = coordinates;
            west = Math.min(west, lng); east = Math.max(east, lng);
            south = Math.min(south, lat); north = Math.max(north, lat);
            const shifted = lng < 0 ? lng + 360 : lng;
            shiftedWest = Math.min(shiftedWest, shifted); shiftedEast = Math.max(shiftedEast, shifted);
        } else {
            coordinates?.forEach(visit);
        }
    };
    features.forEach((feature) => visit(feature.geometry?.coordinates));
    if (!Number.isFinite(west)) return null;
    if (shiftedEast - shiftedWest < east - west) {
        west = shiftedWest > 180 ? shiftedWest - 360 : shiftedWest;
        east = shiftedEast > 180 ? shiftedEast - 360 : shiftedEast;
    }
    return [west, south, east, north];
}

const mercator = (lat) => Math.log(Math.tan(Math.PI / 4 + Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 360));
export function focusGeometry(geometry, limit = Infinity) {
    if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) return null;
    const reduce = (ring) => {
        let reduced = ring;
        for (let tolerance = 0.03; reduced === ring && ring.length > 4 && tolerance >= 0.00000003; tolerance /= 10) {
            reduced = simplifyRing(ring, tolerance);
        }
        return reduced.map(([lng, lat]) => [Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
    };
    if (geometry.type === 'Polygon') {
        return { type: geometry.type, coordinates: geometry.coordinates.map(reduce) };
    }

    // Focus metadata is serialized into the page. Keep the largest parts of highly fragmented boundaries.
    const polygons = geometry.coordinates.length <= limit ? geometry.coordinates : geometry.coordinates
        .map((polygon) => {
            const [west, south, east, north] = geometryBounds([{ geometry: { coordinates: polygon[0] } }]);
            const area = (east < west ? east + 360 - west : east - west) * (north - south);
            return { polygon, area };
        })
        .sort((a, b) => b.area - a.area)
        .slice(0, limit)
        .map(({ polygon }) => polygon);
    return { type: geometry.type, coordinates: polygons.map((polygon) => polygon.map(reduce)) };
}
export function typicalCitySpan(cities) {
    const spans = cities.map((city) => {
        const bounds = city.bbox || geometryBounds([city]);
        if (!bounds) return 0;
        const [west, south, east, north] = bounds;
        const width = (east < west ? east + 360 - west : east - west) / 360;
        const height = Math.abs(mercator(north) - mercator(south)) / (2 * Math.PI);
        return Math.sqrt(width * height);
    }).filter((span) => Number.isFinite(span) && span > 0).sort((a, b) => a - b);
    return spans.length ? spans[Math.floor(spans.length / 2)] : null;
}

export function countryDefinitions() {
    return JSON.parse(fs.readFileSync(path.join(root, 'scripts/countries.json'), 'utf8'));
}

function featureRanges(bytes) {
    const text = bytes.toString('utf8');
    const header = /"features"\s*:\s*\[/.exec(text);
    if (!header) throw new Error('Missing GeoJSON features array.');

    const ranges = [];
    let depth = 0, start = 0, quoted = false;
    for (let i = Buffer.byteLength(text.slice(0, header.index + header[0].length)); i < bytes.length; i++) {
        const byte = bytes[i];
        if (quoted) {
            if (byte === 92) i++;
            else if (byte === 34) quoted = false;
        } else if (byte === 34) quoted = true;
        else if (byte === 123) {
            if (depth++ === 0) start = i;
        } else if (byte === 125 && --depth === 0) {
            ranges.push([start, i - start + 1]);
        } else if (byte === 93 && depth === 0) break;
    }
    return ranges;
}

function readWithBounds(filename) {
    const bytes = fs.readFileSync(filename);
    const features = JSON.parse(bytes.toString('utf8')).features;
    const ranges = featureRanges(bytes);
    if (ranges.length !== features.length) throw new Error(`Cannot index feature offsets in ${filename}.`);
    const chunks = [];
    let cursor = 0;
    features.forEach((feature, index) => {
        const bounds = geometryBounds([feature]);
        if (!bounds || JSON.stringify(feature.bbox) === JSON.stringify(bounds)) return;
        const [start, length] = ranges[index];
        if (Object.hasOwn(feature, 'bbox')) {
            feature.bbox = bounds;
            chunks.push(bytes.subarray(cursor, start), Buffer.from(JSON.stringify(feature)));
            cursor = start + length;
        } else {
            feature.bbox = bounds;
            chunks.push(bytes.subarray(cursor, start + 1), Buffer.from(`"bbox":${JSON.stringify(bounds)},`));
            cursor = start + 1;
        }
    });
    if (chunks.length) {
        chunks.push(bytes.subarray(cursor));
        fs.writeFileSync(filename, Buffer.concat(chunks));
    }
    return features;
}

export function buildLocationIndex(directory, { metadataDirectory = path.join(root, '.geojson.cache') } = {}) {
    const countries = countryDefinitions();
    const catalog = {};
    const index = {};
    const displays = {};
    const administrativeGeometry = {};
    const exists = (filename) => fs.existsSync(filename);
    const read = readWithBounds;
    const describe = (filename, features) => {
        if (displays[filename]) return;
        displays[filename] = { path: filename, bounds: geometryBounds(features) };
        const ranges = featureRanges(fs.readFileSync(path.join(directory, filename)));
        if (ranges.length !== features.length) throw new Error(`Cannot index feature offsets in ${filename}.`);
        administrativeGeometry[filename] = features.flatMap((feature, index) => {
            const id = feature.properties?.shapeID;
            const bounds = feature.bbox;
            return id && bounds ? [[id, bounds, ...ranges[index]]] : [];
        });
    };

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[A-Z]{3}$/.test(entry.name)) continue;
        const country = entry.name;
        const countryDir = path.join(directory, country);
        const features = exists(path.join(countryDir, 'adm1.geojson')) ? read(path.join(countryDir, 'adm1.geojson')) : [];
        const config = countries[country]?.states ? countries[country] : definitionFromFeatures(country, features, metadataDirectory, countries[country]?.className);
        if (features.length) describe(`${country}/adm1.geojson`, features);
        const countryFile = `${country}/adm0.geojson`;
        if (exists(path.join(directory, countryFile))) {
            const roots = read(path.join(directory, countryFile));
            describe(countryFile, roots);
            const ids = [...new Set(roots.map((feature) => feature.properties?.shapeID).filter(Boolean))];
            if (ids.length !== 1) throw new Error(`Expected one country shapeID in ${countryFile}.`);
            catalog[country] = { id: ids[0], className: config.className, name: roots[0].properties.shapeName };
        }
        const states = {};
        for (const [code, name] of Object.entries(config.states)) {
            const names = [name, ...Object.entries(config.aliases).filter(([, value]) => value === code).map(([alias]) => alias)];
            const feature = features.find(({ properties: p }) => config.stateIds?.[code] && p.shapeID === config.stateIds[code])
                ?? features.find(({ properties: p }) => config.prefix && (p.shapeISO === `${config.prefix}-${code}` || p.shapeISO === code))
                ?? features.find(({ properties: p }) => names.some((name) => normalize(p.shapeName) === normalize(name)));
            const stateFolder = feature?.properties.shapeISO === code ? code.split('-').at(-1) : code;
            const filename = `${country}/${stateFolder}/adm2.geojson`;
            const available = exists(path.join(directory, filename));
            const cities = available ? read(path.join(directory, filename)) : [];
            if (available) describe(filename, cities);
            states[code] = {
                names: [...new Set([...names, feature?.properties.shapeName].filter(Boolean))],
                path: available ? filename : null,
                cities: cities.map((feature) => [feature.properties.shapeID, feature.properties.shapeName, feature.bbox ?? null]),
                bounds: geometryBounds(cities),
                focusBounds: feature?.bbox ?? null,
                focusGeometry: feature ? focusGeometry(feature.geometry, countries[country]?.states ? Infinity : 256) : null,
                featureId: feature?.properties.shapeID ?? null,
                citySpan: typicalCitySpan(cities),
            };
        }

        const nationalFile = path.join(countryDir, 'adm2.geojson');
        if (Object.values(states).some((state) => !state.path) && exists(nationalFile)) {
            const grouped = {};
            const nationalCities = read(nationalFile);
            describe(`${country}/adm2.geojson`, nationalCities);
            for (const city of nationalCities) {
                if (!city.geometry) continue;
                const point = pointOnFeature(city);
                const parent = features.find((feature) => feature.geometry && booleanPointInPolygon(point, feature));
                if (!parent) continue;
                const code = Object.keys(states).find((key) => states[key].names.some((name) => normalize(name) === normalize(parent.properties.shapeName)));
                if (!code || states[code].path?.endsWith('/adm2.geojson') && states[code].path !== `${country}/adm2.geojson`) continue;
                states[code].path = `${country}/adm2.geojson`;
                states[code].cities.push([city.properties.shapeID, city.properties.shapeName, city.bbox ?? null]);
                (grouped[code] ??= []).push(city);
            }
            Object.entries(grouped).forEach(([code, cities]) => {
                states[code].bounds = geometryBounds(cities);
                states[code].citySpan = typicalCitySpan(cities);
            });
        }
        index[country] = states;
    }
    const remaining = (folder) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const file = path.join(folder, entry.name);
            if (entry.isDirectory()) remaining(file);
            else if (/^adm[012]\.geojson$/.test(entry.name)) {
                const canonical = file;
                const filename = path.relative(directory, canonical);
                if (!displays[filename]) describe(filename, read(canonical));
            }
        }
    };
    remaining(directory);
    const locationDirectory = path.join(directory, 'locations');
    fs.mkdirSync(locationDirectory, { recursive: true });
    for (const [country, states] of Object.entries(index)) {
        fs.writeFileSync(path.join(locationDirectory, `${country}.json`), JSON.stringify(states));
        if (!catalog[country]) continue;
        const prefixes = [catalog[country].id];
        for (const state of Object.values(states)) {
            prefixes.push(state.featureId, ...state.cities.map(([id]) => id));
        }
        catalog[country].shapePrefixes = [...new Set(prefixes.filter(Boolean).map((id) => id.split('B', 1)[0]))].sort();
    }
    fs.writeFileSync(path.join(directory, 'catalog.json'), JSON.stringify(catalog));
    fs.writeFileSync(path.join(directory, 'geometry.json'), JSON.stringify(displays));
    fs.writeFileSync(path.join(directory, 'administrative-geometry.json'), JSON.stringify(administrativeGeometry));
    fs.rmSync(path.join(directory, 'municipal-geometry.json'), { force: true });
    fs.rmSync(path.join(directory, 'display.json'), { force: true });
    return index;
}

export function definitionFromFeatures(country, features, metadataDirectory, configuredClassName) {
    const metadataFile = path.join(metadataDirectory, `${country}-ADM0-meta.json`);
    const raw = fs.existsSync(metadataFile) ? JSON.parse(fs.readFileSync(metadataFile, 'utf8')) : {};
    const metadata = Array.isArray(raw) ? raw[0] : raw;
    const name = metadata.boundaryName || country;
    const className = configuredClassName ?? name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-zA-Z0-9]+/)
        .filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join('');
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(className)) throw new Error(`Cannot generate a class name for ${country}.`);
    const states = {};
    const stateIds = {};
    const codeFromName = (name) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').toUpperCase();
    const codes = features.map(({ properties: { shapeISO, shapeName } }) => (
        shapeISO && !/^(?:None|N\/A)$/i.test(shapeISO) && !/[\\/]/.test(shapeISO) && shapeISO !== country
            ? (shapeISO.split('-').slice(1).join('-') || shapeISO).toUpperCase()
            : codeFromName(shapeName)
    ));
    const counts = new Map();
    for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
    for (const [index, feature] of features.entries()) {
        const { shapeName, shapeID } = feature.properties;
        const preferred = codes[index];
        const base = (counts.get(preferred) > 1 ? codeFromName(shapeName) : preferred) || country;
        const code = Object.hasOwn(states, base) ? `${base}-${shapeID.split('B').at(-1)}` : base;
        if (Object.hasOwn(states, code)) throw new Error(`Duplicate state code ${country}/${code}.`);
        states[code] = shapeName;
        stateIds[code] = feature.properties.shapeID;
    }
    return { className, prefix: null, states, stateIds, aliases: {} };
}

const phpString = (value) => `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const phpUnion = (values) => {
    if (values.some((value) => /[\r\n]|\*\//.test(value))) return 'string';
    return [...new Set(values)].sort().map(phpString).join('|') || 'string';
};

export function generateCountryClasses(directory, output = path.join(root, 'src/Countries')) {
    const catalog = JSON.parse(fs.readFileSync(path.join(directory, 'catalog.json'), 'utf8'));
    const names = new Set();
    fs.mkdirSync(output, { recursive: true });
    for (const [iso, country] of Object.entries(catalog)) {
        const name = country.className;
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name) || names.has(name)
            || ['Country', 'Boundary', 'AdministrativeBoundary'].includes(name)) {
            throw new Error(`Country class name collision: ${name}.`);
        }
        names.add(name);
        const locations = JSON.parse(fs.readFileSync(path.join(directory, 'locations', `${iso}.json`), 'utf8'));
        const states = phpUnion(Object.keys(locations));
        const cities = phpUnion(Object.values(locations).flatMap((state) => state.cities.map(([, city]) => city)));
        const methods = [
            [`@param ${states} $code`, 'state(string $code)', 'string', 'parent::state($code)'],
            [`@param ${states} $state\n     * @param ${cities} $name`, 'city(string $state, string $name)', 'string', 'parent::city($state, $name)'],
            [`@param array<${states}, int|float|null> $values\n     * @return array<string, int|float|null>`, 'states(array $values)', 'array', 'parent::states($values)'],
            [`@param ${states} $state\n     * @param array<${cities}, int|float|null> $values\n     * @return array<string, int|float|null>`, 'cities(string $state, array $values)', 'array', 'parent::cities($state, $values)'],
        ].map(([doc, signature, returns, call]) => `    /**\n     * ${doc}\n     */\n    public static function ${signature}: ${returns}\n    {\n        return ${call};\n    }`).join('\n\n');
        const source = `<?php\n\nnamespace EduardoRibeiroDev\\FilamentLeaflet\\Countries;\n\n/** Generated by npm run build:locations. */\nfinal class ${name} extends Country\n{\n    protected const ISO_CODE = ${phpString(iso)};\n\n${methods}\n}\n`;
        const filename = path.join(output, `${name}.php`);
        if (!fs.existsSync(filename) || fs.readFileSync(filename, 'utf8') !== source) fs.writeFileSync(filename, source);
    }
}

export function validateRegionTranslations(directory = path.join(root, 'dist/geojson'), languageDirectory = path.join(root, 'resources/lang')) {
    return execFileSync('php', [path.join(root, 'scripts/validate-region-translations.php'), directory, languageDirectory], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
}

const distribution = path.join(root, 'dist/geojson');
const distributedMetadata = ['catalog.json'];

export function geoJsonSource(metadata) {
    return {
        id: metadata.boundaryID,
        source: metadata.boundarySource,
        sourceUrl: metadata.boundarySourceURL,
        license: metadata.boundaryLicense,
        licenseUrl: metadata.licenseSource,
        download: metadata.simplifiedGeometryGeoJSON || metadata.gjDownloadURL,
    };
}

function writeDataLicenses(manifest) {
    const cell = (value) => String(value || 'Unavailable').replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
    const label = (value, url) => {
        const formatted = cell(value);
        if (!url?.trim()) return formatted;
        const target = /^https?:\/\//i.test(url) ? url.trim() : `https://${url.trim()}`;
        return `[${formatted}](<${target.replace(/[<>\s]/g, encodeURIComponent)}>)`;
    };
    const rows = [];
    for (const country of Object.keys(manifest).sort()) {
        for (const [level, source] of Object.entries(manifest[country].sources ?? {}).sort()) {
            rows.push(`| ${country} | ${level} | ${label(source.id, source.download)} | ${label(source.source, source.sourceUrl)} | ${label(source.license, source.licenseUrl)} |`);
        }
    }
    fs.writeFileSync(path.join(root, 'DATA-LICENSES.md'), [
        '# Administrative boundary data licenses',
        '',
        'Generated from the metadata recorded for the packaged GeoJSONs. The [MIT license](LICENSE.md) covers the package code.',
        '',
        'Boundary data comes from [geoBoundaries gbOpen](https://www.geoboundaries.org/). Filament Leaflet simplifies the geometry and organizes subdivisions for publication.',
        '',
        '| ISO3 | Level | geoBoundaries dataset | Original source | Original license |',
        '| --- | --- | --- | --- | --- |',
        ...rows,
        '',
    ].join('\n'));
}

export function recordTileSizes(geometry, files, archive) {
    for (const file of files) {
        const tiles = geometry[file].tiles;
        const fullSize = archive.getEntry(file).header.compressedSize;
        for (const grid of [tiles, tiles.detail].filter(Boolean)) {
            const directory = file.replace(/\.geojson$/, `.tiles/${grid.zoom}`);
            grid.fullSize = fullSize;
            grid.sizes = Object.fromEntries(Object.entries(grid.columns).map(([column, rows]) => [
                column, rows.map((row) => archive.getEntry(`${directory}/${column}/${row}.geojson`).header.compressedSize),
            ]));
        }
    }
}

export async function packageGeoJson(directory, output = distribution) {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
    const manifest = read('manifest.json');
    const geometry = read('geometry.json');
    const paths = Object.keys(geometry).sort();
    const index = read('administrative-geometry.json');
    const tileZooms = { adm0: 5, adm1: 5, adm2: 6 };

    fs.mkdirSync(output, { recursive: true });
    for (const country of Object.keys(manifest).sort()) {
        const files = paths.filter((file) => file.startsWith(`${country}/`));
        if (!files.length || files.some((file) => !Object.hasOwn(index, file))) {
            throw new Error(`Incomplete geometry index for ${country}.`);
        }

        const zip = new AdmZip();
        for (const file of files) {
            const bytes = fs.readFileSync(path.join(directory, file));
            zip.addFile(file, bytes);
            const level = path.basename(file, '.geojson');
            const zoom = tileZooms[level];
            const collection = JSON.parse(bytes);
            const writeGrid = (data, gridZoom) => {
                const tileDirectory = file.replace(/\.geojson$/, `.tiles/${gridZoom}`);
                return buildGeometryTiles(data, gridZoom, (tile, features) => {
                    zip.addFile(`${tileDirectory}/${tile}`, Buffer.from(JSON.stringify(features)));
                });
            };
            const detailed = bytes.length > 512 * 1024;
            if (detailed) {
                const detail = writeGrid(collection, zoom + 2);
                const bounds = collection.features.map((feature) => feature.bbox);
                delete collection.simplification;
                await simplifyFeatureCollections([collection], level === 'adm2' ? 450 : 1000);
                collection.features.forEach((feature, index) => { feature.bbox = bounds[index]; });
                geometry[file].tiles = { ...writeGrid(collection, zoom), detail };
            } else {
                geometry[file].tiles = writeGrid(collection, zoom);
            }
        }
        const countryIndex = Object.fromEntries(files.map((file) => [file, index[file]]));
        zip.addFile(`${country}/administrative-geometry.json`, Buffer.from(JSON.stringify(countryIndex)));

        const archiveDate = new Date(1980, 0, 1);
        for (const entry of zip.getEntries()) {
            entry.header.time = archiveDate;
        }

        const archive = zip.toBuffer();
        recordTileSizes(geometry, files, zip);
        manifest[country].sha256 = createHash('sha256').update(archive).digest('hex');
        fs.writeFileSync(path.join(output, `${country}.zip`), archive);
        console.log(`Packaged tiles for ${country}.`);
    }

    fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(output, 'geometry.json'), JSON.stringify(geometry));
    for (const filename of distributedMetadata) {
        fs.copyFileSync(path.join(directory, filename), path.join(output, filename));
    }
    const locationDirectory = path.join(output, 'locations');
    fs.mkdirSync(locationDirectory, { recursive: true });
    for (const country of Object.keys(manifest)) {
        const filename = `${country}.json`;
        fs.copyFileSync(path.join(directory, 'locations', filename), path.join(locationDirectory, filename));
    }
    for (const filename of fs.readdirSync(locationDirectory)) {
        if (/^[A-Z]{3}\.json$/.test(filename) && !Object.hasOwn(manifest, filename.slice(0, 3))) {
            fs.rmSync(path.join(locationDirectory, filename));
        }
    }
    fs.rmSync(path.join(output, 'locations.json'), { force: true });
    for (const filename of fs.readdirSync(output)) {
        const match = /^([A-Z]{3})\.zip$/.exec(filename);
        if (match && !Object.hasOwn(manifest, match[1])) {
            fs.rmSync(path.join(output, filename));
        }
    }
}

export function extractGeoJsonArchives(directory, excludes = []) {
    const manifest = JSON.parse(fs.readFileSync(path.join(distribution, 'manifest.json'), 'utf8'));
    for (const country of excludes) delete manifest[country];
    for (const country of Object.keys(manifest)) {
        const archive = new AdmZip(path.join(distribution, `${country}.zip`));
        for (const entry of archive.getEntries()) {
            if (/^adm[012]\.geojson$/.test(entry.name)) {
                archive.extractEntryTo(entry, directory, true, false);
            }
        }
    }
    return manifest;
}

export async function withGeoJsonWorkspace(callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'filament-leaflet-geojson-'));
    try {
        const manifest = extractGeoJsonArchives(directory);
        fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
        return await callback(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

export async function rebuildGeoJsonMetadata(directory, options) {
    const index = buildLocationIndex(directory, options);
    console.log(validateRegionTranslations(directory).trim());
    generateCountryClasses(directory);
    await packageGeoJson(directory);
    writeDataLicenses(JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')));
    console.log(`Indexed and packaged ${Object.keys(index).length} countries.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await withGeoJsonWorkspace(rebuildGeoJsonMetadata);
}
