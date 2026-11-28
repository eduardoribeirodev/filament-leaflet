const metadataKey = 'filament-leaflet';

export function geoJsonPointLayer(L, feature, latlng, options) {
    const metadata = feature.properties?.[metadataKey];

    if (Number.isFinite(metadata?.radius) && metadata.radius >= 0) {
        const circleOptions = { ...options, radius: metadata.radius };
        if (metadata.shape === 'Circle') return L.circle(latlng, circleOptions);
        if (metadata.shape === 'CircleMarker') return L.circleMarker(latlng, circleOptions);
    }

    return L.marker(latlng, options);
}

export class GeoJsonDrawings {
    constructor(L, map, { collection, disabled }) {
        this.L = L;
        this.map = map;
        this.disabled = disabled;
        this.group = L.featureGroup().addTo(map);
        this.features = new Map();
        this.replace(collection);

        if (!disabled) {
            map.pm.setGlobalOptions({ layerGroup: this.group });
            map.on('pm:create', ({ layer, shape }) => this.create(layer, shape));
            map.on('pm:remove', ({ layer }) => this.remove(layer));
        }
    }

    replace(collection) {
        if (this.serialized === JSON.stringify(collection)) return;

        this.collection = collection ?? { type: 'FeatureCollection', features: [] };
        this.serialized = JSON.stringify(collection);
        this.features.clear();
        this.group.clearLayers();

        for (const feature of this.collection.features ?? []) {
            const type = feature.geometry?.type;
            const pmIgnore = this.disabled || type === 'MultiPoint' || type === 'GeometryCollection';
            const options = {
                pmIgnore,
                pointToLayer: (item, latlng) => geoJsonPointLayer(this.L, item, latlng, { pmIgnore }),
            };
            const part = this.L.geoJSON(feature, options);
            const [rendered] = part.getLayers();
            let layer = rendered;
            if (rendered && type === 'Polygon' && feature.properties?.[metadataKey]?.shape === 'Rectangle') {
                layer = this.L.rectangle(rendered.getBounds(), { pmIgnore });
            }
            if (rendered) part.removeLayer(rendered);
            this.track(layer, feature, !pmIgnore);
        }
    }

    track(layer, feature, editable) {
        const key = layer ?? feature;
        this.features.set(key, feature);
        if (!layer) return;

        this.group.addLayer(layer);
        if (editable) {
            layer.on('pm:change pm:update pm:dragend dragend', () => this.update(layer));
        }
    }

    create(layer, shape) {
        const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${this.L.stamp(layer)}`;
        const feature = { ...layer.toGeoJSON(false), id };

        if (shape === 'Circle' || shape === 'CircleMarker' || shape === 'Rectangle') {
            feature.properties[metadataKey] = shape === 'Rectangle'
                ? { shape }
                : { shape, radius: layer.getRadius() };
        }

        this.track(layer, feature, true);
        this.publish();
    }

    update(layer) {
        const previous = this.features.get(layer);
        if (!previous) return;

        const { geometry } = layer.toGeoJSON(false);
        const metadata = previous.properties?.[metadataKey];
        const radius = metadata?.shape === 'Circle' || metadata?.shape === 'CircleMarker'
            ? layer.getRadius?.()
            : undefined;

        if (JSON.stringify(geometry) === JSON.stringify(previous.geometry)
            && (radius === undefined || radius === metadata.radius)) return;

        const feature = { ...previous, geometry };
        delete feature.bbox;
        if (typeof radius === 'number') {
            feature.properties = { ...feature.properties, [metadataKey]: { ...metadata, radius } };
        }

        this.features.set(layer, feature);
        this.publish();
    }

    remove(layer) {
        if (!this.features.delete(layer)) return;

        this.group.removeLayer(layer);
        this.publish();
    }

    publish() {
        this.collection = { ...this.collection, features: [...this.features.values()] };
        delete this.collection.bbox;
        this.serialized = JSON.stringify(this.collection);
        this.onChange?.(this.collection);
    }
}
