import assert from 'node:assert/strict';
import test from 'node:test';
import { GeoJsonDrawings } from '../resources/js/geojson-drawings.js';

class Layer {
    handlers = new Map();

    constructor(geometry, radius) {
        this.geometry = geometry;
        this.radius = radius;
    }

    on(events, callback) {
        for (const event of events.split(' ')) this.handlers.set(event, callback);
    }

    fire(event, payload) {
        this.handlers.get(event)?.(payload);
    }

    toGeoJSON() {
        return { type: 'Feature', properties: {}, geometry: this.geometry };
    }

    getRadius() {
        return this.radius;
    }
}

class Group extends Set {
    addTo() { return this; }
    addLayer(layer) { this.add(layer); }
    removeLayer(layer) { this.delete(layer); }
    clearLayers() { this.clear(); }
}

const leaflet = {
    featureGroup: () => new Group(),
    stamp: () => 1,
    circle: ({ lat, lng }, { radius }) => new Layer({ type: 'Point', coordinates: [lng, lat] }, radius),
    geoJSON(feature, options) {
        return {
            getLayers: () => [
                options.pointToLayer(feature, { lng: feature.geometry.coordinates[0], lat: feature.geometry.coordinates[1] }),
            ],
            removeLayer() {},
        };
    },
};

test('Geoman drawing state survives hydration and tracks changes through removal', () => {
    const map = new Layer();
    map.pm = { setGlobalOptions: ({ layerGroup }) => { map.drawingGroup = layerGroup; } };
    const drawings = new GeoJsonDrawings(leaflet, map, { collection: null, disabled: false });
    const changes = [];
    drawings.onChange = (collection) => changes.push(collection);

    const circle = new Layer({ type: 'Point', coordinates: [-56, -15] }, 500);
    map.fire('pm:create', { layer: circle, shape: 'Circle' });
    const [created] = changes;
    const { id } = created.features[0];
    assert.equal(typeof id, 'string');
    assert.equal(created.features[0].properties['filament-leaflet'].radius, 500);
    assert.deepEqual(created.features[0].geometry.coordinates, [-56, -15]);

    drawings.replace(JSON.parse(JSON.stringify(created)));
    assert.ok(map.drawingGroup.has(circle), 'Local state echoes retain their Leaflet layer');

    circle.radius = 750;
    circle.fire('pm:change');
    circle.fire('pm:update');
    assert.equal(changes.length, 2, 'Equivalent edit events do not republish state');
    const updated = changes.at(-1);
    assert.equal(updated.features[0].properties['filament-leaflet'].radius, 750);

    assert.equal(updated.features[0].id, id);

    drawings.replace(null);
    drawings.replace(updated);
    const [reopened] = map.drawingGroup;
    assert.equal(reopened.getRadius(), 750);
    map.fire('pm:remove', { layer: circle });
    assert.equal(changes.length, 2, 'Layers from a previous field state are ignored');
    map.fire('pm:remove', { layer: reopened });
    assert.deepEqual(changes.at(-1), { type: 'FeatureCollection', features: [] });
});
