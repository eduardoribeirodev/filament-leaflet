import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import path from 'path';
import { countryDefinitions } from './scripts/build-location-index.mjs';
import { geojsonSplitPlugin } from './vite-plugins/geojson-split';

const selectedCountries = process.env.GEOJSON_COUNTRIES?.split(',').map((country) => country.trim().toUpperCase());

export default defineConfig({
    build: {
        outDir: 'dist/map',
        emptyOutDir: true,
        cssCodeSplit: false,
        assetsInlineLimit: Number.POSITIVE_INFINITY,
        rollupOptions: {
            input: {
                'leaflet-map-field': path.resolve(__dirname, 'resources/js/leaflet-map-field.js'),
                'leaflet-map-entry': path.resolve(__dirname, 'resources/js/leaflet-map-entry.js'),
                'leaflet-map-column': path.resolve(__dirname, 'resources/js/leaflet-map-column.js'),
                'leaflet-map-widget': path.resolve(__dirname, 'resources/js/leaflet-map-widget.js'),
            },
            preserveEntrySignatures: 'strict',
            output: {
                entryFileNames: '[name].js',
                chunkFileNames: '[name].js',
                assetFileNames: (asset) => asset.names.includes('style.css')
                    ? 'leaflet-map.css'
                    : 'assets/[name]-[hash][extname]',
            },
        },
    },
    plugins: [
        {
            name: 'version-map-core-imports',
            generateBundle(_, bundle) {
                const core = bundle['leaflet-map-core.js'];

                if (core?.type !== 'chunk') {
                    this.error('The build did not produce the shared Leaflet core.');
                }

                core.code = core.code.replace(/[ \t]+$/gm, '');
                const version = createHash('sha256').update(core.code).digest('hex').slice(0, 16);

                for (const chunk of Object.values(bundle)) {
                    if (chunk.type === 'chunk' && chunk.imports.includes(core.fileName)) {
                        chunk.code = chunk.code.replace(
                            /\bfrom\s*(["'])\.\/leaflet-map-core\.js\1/,
                            `from"./leaflet-map-core.js?v=${version}"`,
                        );
                    }
                }
            },
        },
        ...(process.env.BUILD_GEOJSON === 'true' ? [geojsonSplitPlugin({
            countries: selectedCountries ?? Object.keys(countryDefinitions()),
            preserveOtherCountries: selectedCountries !== undefined,
            outDir: 'build/geojson'
        })] : []),
    ],
});
