import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const types = ['field', 'entry', 'widget', 'column'];
const assetDirectory = new URL('../dist/map/', import.meta.url);

test('the built maps use separate Alpine modules with a shared, versioned core', async () => {
    const core = await readFile(new URL('leaflet-map-core.js', assetDirectory));
    const version = createHash('sha256').update(core).digest('hex').slice(0, 16);

    await Promise.all(types.map(async (type) => {
        const module = await readFile(new URL(`leaflet-map-${type}.js`, assetDirectory), 'utf8');
        const imports = [...module.matchAll(/\bfrom\s*["']\.\/([^"']+)["']/g)];

        assert.equal(imports.length, 1, type);
        assert.equal(imports[0][1], `leaflet-map-core.js?v=${version}`);
        assert.match(module, /\bas default\b/);
    }));
});

test('the map view loads the matching Alpine module and stylesheet on demand', async () => {
    const view = await readFile(new URL('../resources/views/components/map.blade.php', import.meta.url), 'utf8');
    const provider = await readFile(new URL('../src/FilamentLeafletServiceProvider.php', import.meta.url), 'utf8');

    for (const type of types) {
        const factory = `leafletMap${type[0].toUpperCase()}${type.slice(1)}`;
        assert.ok(view.includes(`isset($${type}) => ['leaflet-map-${type}', '${factory}']`));
        assert.ok(provider.includes(`AlpineComponent::make('leaflet-map-${type}', __DIR__ . '/../dist/map/leaflet-map-${type}.js')`));
    }

    assert.match(provider, /Css::make\('leaflet', [^)]+\)->loadedOnRequest\(\)/);
    assert.ok(provider.includes("AlpineComponent::make('leaflet-map-core', __DIR__ . '/../dist/map/leaflet-map-core.js')"));
    assert.match(view, /\bx-load\s+x-load-src="\{\{ FilamentAsset::getAlpineComponentSrc\(\$mapAsset,/);
    assert.match(view, /x-load-css="\[@js\(FilamentAsset::getStyleHref\('leaflet',/);
    assert.match(view, /x-data="\{\{ \$mapFactory \}\}\(\s+\$wire,\s+\{\{ Js::from\(\$config\) \}\}/);
});
