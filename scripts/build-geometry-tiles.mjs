import clipping from 'polygon-clipping';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';

const latLimit = 85.05112878;
const radians = Math.PI / 180;

function boundsOf(ring) {
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const [lng, lat] of ring) {
        west = Math.min(west, lng); south = Math.min(south, lat);
        east = Math.max(east, lng); north = Math.max(north, lat);
    }
    return [west, south, east, north];
}

// Clip actual ring edges separately so artificial tile borders are never stroked.
function clipRing(ring, [west, south, east, north]) {
    const lines = [];
    let line;
    for (let i = 1; i < ring.length; i++) {
        const [x, y] = ring[i - 1];
        const [nextX, nextY] = ring[i];
        const dx = nextX - x, dy = nextY - y;
        const limits = [[-dx, x - west], [dx, east - x], [-dy, y - south], [dy, north - y]];
        let start = 0, end = 1;
        for (const [direction, distance] of limits) {
            if (direction < 0) start = Math.max(start, distance / direction);
            else if (direction > 0) end = Math.min(end, distance / direction);
            else if (distance < 0) end = -1;
        }
        if (start >= end) {
            line = null;
            continue;
        }
        if (!line || start > 0) {
            line = [start === 0 ? ring[i - 1] : [x + dx * start, y + dy * start]];
            lines.push(line);
        }
        line.push(end === 1 ? ring[i] : [x + dx * end, y + dy * end]);
        if (end < 1) line = null;
    }
    return lines;
}

export function buildGeometryTiles(collection, zoom, write) {
    const scale = 2 ** zoom;
    const index = (value) => Math.max(0, Math.min(scale - 1, Math.floor(value)));
    const column = (lng) => index((lng + 180) / 360 * scale);
    const row = (lat) => index((1 - Math.asinh(Math.tan(Math.max(-latLimit, Math.min(latLimit, lat)) * radians)) / Math.PI) / 2 * scale);
    const lng = (x) => x / scale * 360 - 180;
    const lat = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / scale))) / radians;
    const candidates = new Map();
    for (const feature of collection.features) {
        const { geometry, properties } = feature;
        if (!geometry) continue;
        const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
        for (const polygon of polygons) {
            const [west, south, east, north] = boundsOf(polygon[0]);
            for (let x = column(west); x <= column(east); x++) {
                for (let y = row(north); y <= row(south); y++) {
                    const key = `${x}/${y}`;
                    if (!candidates.has(key)) candidates.set(key, new Map());
                    const features = candidates.get(key);
                    if (!features.has(feature)) features.set(feature, []);
                    features.get(feature).push({ polygon, bounds: [west, south, east, north] });
                }
            }
        }
    }
    const columns = {};
    for (const [key, candidatesForTile] of candidates) {
        const [x, y] = key.split('/').map(Number);
        const bounds = [lng(x), lat(y + 1), lng(x + 1), lat(y)];
        const [w, s, e, n] = bounds;
        const rectangle = [[[w, s], [e, s], [e, n], [w, n], [w, s]]];
        const features = [];
        for (const [{ properties, bbox: regionBounds }, polygons] of candidatesForTile) {
            const fills = [], outlines = [];
            for (const { polygon, bounds: part } of polygons) {
                if (part[0] >= w && part[1] >= s && part[2] <= e && part[3] <= n) {
                    fills.push(polygon);
                    outlines.push(...polygon);
                    continue;
                }

                const edges = polygon.flatMap((ring) => clipRing(ring, bounds));
                if (edges.length) {
                    fills.push(...clipping.intersection(polygon, rectangle));
                    outlines.push(...edges);
                } else if (booleanPointInPolygon([(w + e) / 2, (s + n) / 2], { type: 'Polygon', coordinates: polygon })) {
                    fills.push(rectangle);
                }
            }
            if (fills.length) features.push({ type: 'Feature', properties, bbox: bounds, tileRole: 'fill', regionBounds,
                geometry: { type: 'MultiPolygon', coordinates: fills } });
            if (outlines.length) features.push({ type: 'Feature', properties, bbox: bounds, tileRole: 'outline',
                geometry: { type: 'MultiLineString', coordinates: outlines } });
        }
        if (!features.length) continue;
        write(`${key}.geojson`, { type: 'FeatureCollection', features });
        (columns[x] ??= []).push(y);
    }
    for (const rows of Object.values(columns)) rows.sort((a, b) => a - b);
    return { zoom, columns };
}
