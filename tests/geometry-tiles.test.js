import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGeometryTiles } from '../scripts/build-geometry-tiles.mjs';
import { BoundarySourceCache, createBoundaryValueFormatter, GeoJsonBoundaryController, resolveBoundaryData } from '../resources/js/geojson-boundary.js';

test('tiles preserve shapeIDs and stroke original edges only', () => {
    const properties = { shapeID: 'province', shapeName: 'Province' };
    const geometry = { type: 'Polygon', coordinates: [[[-10, 1], [10, 1], [10, 10], [-10, 10], [-10, 1]]] };
    const tiles = new Map();
    const metadata = buildGeometryTiles({ features: [{ properties, geometry }] }, 1,
        (filename, collection) => tiles.set(filename, collection));
    assert.deepEqual(metadata, { zoom: 1, columns: { 0: [0], 1: [0] } });
    for (const collection of tiles.values()) {
        const [fill, outline] = collection.features;
        assert.equal(fill.properties.shapeID, 'province');
        assert.equal(fill.tileRole, 'fill');
        assert.equal(outline.properties.shapeID, 'province');
        assert.equal(outline.tileRole, 'outline');
        for (const line of outline.geometry.coordinates) {
            for (let i = 1; i < line.length; i++) {
                assert.ok(line[i - 1][0] !== 0 || line[i][0] !== 0, 'No artificial meridian outline.');
            }
        }
    }
});

test('visible tile requests preserve region filters and fall back to the full source', async () => {
    const source = { type: 'url', value: '/adm1', bounds: [-30, 10, 30, 60], featureIds: ['included'],
        tiles: { url: '/tiles', zoom: 2, columns: { 1: [1], 2: [1, 2] } } };
    const viewport = [2, 20, 10, 35];
    const data = { source };
    assert.equal(resolveBoundaryData(data, 1, viewport).data.source, source);
    const selection = resolveBoundaryData(data, 2, viewport).data.source;
    assert.deepEqual(selection.value.map((part) => part.value), ['/tiles/2/1.geojson']);
    const features = ['included', 'excluded'].map((shapeID) => ({ properties: { shapeID } }));
    const calls = [];
    const cache = new BoundarySourceCache(async (url) => {
        calls.push(url);
        return { ok: url === '/adm1', json: async () => ({ type: 'FeatureCollection', features }) };
    });
    assert.deepEqual((await cache.load(selection)).features, features.slice(0, 1));
    assert.deepEqual(calls, ['/tiles/2/1.geojson', '/adm1']);
});

test('ADM2 tiles use each selected state source and keep the full region bounds', () => {
    const feature = {
        properties: { shapeID: 'municipality' },
        bbox: [-10, 1, 10, 10],
        geometry: { type: 'Polygon', coordinates: [[[-10, 1], [10, 1], [10, 10], [-10, 10], [-10, 1]]] },
    };
    const tiles = [];
    buildGeometryTiles({ features: [feature] }, 1, (_, collection) => tiles.push(collection));
    for (const { features } of tiles) {
        assert.deepEqual(features[0].regionBounds, feature.bbox);
    }

    const sources = ['first', 'second'].map((state) => ({
        type: 'url', value: `/country/${state}/adm2.geojson`, state, bounds: [-20, 0, 20, 40],
        tiles: { url: `/country/${state}/adm2.tiles/7`, zoom: 7, columns: { 64: [63] } },
    }));
    const result = resolveBoundaryData({ source: { type: 'collection', value: sources } }, 7, [0, 1, 2, 2]);
    assert.deepEqual(result.data.source.value.map((part) => part.value[0].value), [
        '/country/first/adm2.tiles/7/64/63.geojson', '/country/second/adm2.tiles/7/64/63.geojson',
    ]);
});


test('ADM1 can enter before its tile grid and ADM2 can use tiles at its zoom floor', () => {
    const bounds = [-12, -12, 12, 12];
    const viewport = [-2, -2, 2, 2];
    const view = { center: [0, 0], bounds: viewport, size: [1000, 600] };
    const tiled = (level, zoom) => ({
        type: 'url', value: `/adm${level}.geojson`, ...(level === 2 && { state: 'S' }), bounds,
        tiles: { url: `/adm${level}.tiles/${zoom}`, zoom, columns: { [2 ** (zoom - 1)]: [2 ** (zoom - 1)] } },
    });
    const data = { administrative: {
        levels: { 0: { source: tiled(0, 5) }, 1: { source: tiled(1, 5) }, 2: { source: tiled(2, 6) } },
        auto: { contextual: true, countryBounds: bounds, states: [{ code: 'S', bounds, cityCount: 4, citySpan: 0.01 }] },
    } };
    const earlyAdm1 = resolveBoundaryData(data, 4, viewport, view);
    assert.equal(earlyAdm1.autoDecision.level, 1);
    assert.equal(earlyAdm1.data.source.value, '/adm1.geojson');
    const adm1 = resolveBoundaryData(data, 5, viewport, view, { level: 2, focusState: 'S' });
    assert.equal(adm1.autoDecision.level, 1);
    assert.equal(adm1.data.source.value[0].value, '/adm1.tiles/5/16/16.geojson');
    const adm2 = resolveBoundaryData(data, 6, viewport, view, adm1.autoDecision);
    assert.equal(adm2.autoDecision.level, 2);
    assert.equal(adm2.data.source.value[0].value, '/adm2.tiles/6/32/32.geojson');
    assert.equal(adm2.parts[0].source.value[0].value, '/adm1.tiles/5/16/16.geojson');
});


test('a viewport with larger compressed tiles keeps the full source', () => {
    const source = { type: 'url', value: '/adm1', bounds: [-30, 10, 30, 60],
        tiles: { url: '/tiles', zoom: 2, columns: { 2: [1] }, sizes: { 2: [500] }, fullSize: 400 } };
    assert.equal(resolveBoundaryData({ source }, 2, [2, 20, 10, 35]).data.source, source);
    source.tiles.fullSize = 600;
    assert.equal(resolveBoundaryData({ source }, 2, [2, 20, 10, 35]).data.source.type, 'collection');
});


test('sources switch from their simplified grid to the detailed grid at its zoom', () => {
    const source = {
        type: 'url', value: '/adm1', bounds: [0, 0, 20, 20],
        tiles: {
            url: '/coarse', zoom: 5, columns: { 16: [15] },
            detail: { url: '/detail', zoom: 7, columns: { 64: [63] } },
        },
    };
    const viewport = [0.2, 0.2, 1, 1];
    assert.equal(resolveBoundaryData({ source }, 6.9, viewport).data.source.value[0].value, '/coarse/16/15.geojson');
    assert.equal(resolveBoundaryData({ source }, 7, viewport).data.source.value[0].value, '/detail/64/63.geojson');
});

test('tile selection uses the visible bounds instead of the padded renderer bounds', () => {
    const source = { type: 'url', value: '/adm1', bounds: [-60, 0, 60, 60],
        tiles: { url: '/tiles', zoom: 2, columns: { 1: [1], 2: [1] } } };
    const view = { bounds: [2, 20, 10, 35] };
    const selection = resolveBoundaryData({ source }, 2, [-30, 10, 30, 50], view);
    assert.deepEqual(selection.data.source.value.map((part) => part.value), ['/tiles/2/1.geojson']);
});

test('world views retain date-line parts in the same world copy as the base map', async () => {
    const polygon = (west, east) => [[[west, 55], [east, 55], [east, 60], [west, 55]]];
    const features = [
        { bbox: [20, 55, -169, 60], properties: { shapeID: 'Russia' },
            geometry: { type: 'MultiPolygon', coordinates: [polygon(20, 180), polygon(-180, -169)] } },
        { bbox: [172, 55, -65, 60], properties: { shapeID: 'UnitedStates' },
            geometry: { type: 'MultiPolygon', coordinates: [polygon(172, 180), polygon(-180, -65)] } },
    ];
    const controller = new GeoJsonBoundaryController({
        cache: new BoundarySourceCache(),
        data: { administrative: { zoomLevels: [{ minZoom: 0, level: 0 }], levels: {
            0: { source: { type: 'inline', cullFeatures: true, value: { type: 'FeatureCollection', features } } },
        } } },
        getZoom: () => 2,
        getBounds: () => [-180, -70, 180, 75],
        commit: (display) => {
            assert.equal(display.features[0], features[0]);
            assert.equal(display.features[1], features[1]);
            return true;
        },
    });
    assert.equal(await controller.request(), true);
});

test('hover numbers use the app locale for grouping and decimals', () => {
    const format = createBoundaryValueFormatter('pt_BR');
    assert.equal(format(12500.75), '12.500,75');
    assert.equal(createBoundaryValueFormatter('en')(12500), '12,500');
    assert.equal(format('—'), '—');
});
