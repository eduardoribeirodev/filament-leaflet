import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';
import centroid from '@turf/centroid';
import pointOnFeature from '@turf/point-on-feature';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import { countryDefinitions, definitionFromFeatures, extractGeoJsonArchives, geoJsonSource, rebuildGeoJsonMetadata } from '../scripts/build-location-index.mjs';
import { simplifyGeometryDirectory } from '../scripts/simplify-geometry.mjs';

function readGeometry(raw: string, country: string, level: number) {
    const geometry = JSON.parse(raw);
    // These upstream layers include UTF-8 feature names decoded as Latin-1.
    if ((country === 'CHL' && level === 1) || (country === 'PER' && level === 2)) {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        for (const { properties } of geometry.features) {
            const name = properties.shapeName;
            if (!/[ÃÂ][\u0080-\u00bf]/.test(name)) continue;
            try {
                properties.shapeName = decoder.decode(Buffer.from(name, 'latin1'));
            } catch {
                // Keep the original if the whole name cannot be decoded safely.
            }
        }
    }
    return geometry;
}

export interface SplitOptions {
    countries: string[];
    outDir: string;
    cacheDir?: string;
    preserveOtherCountries?: boolean;
}

export function geojsonSplitPlugin({ countries, outDir, cacheDir = '.geojson.cache', preserveOtherCountries = false }: SplitOptions): Plugin {
    return {
        name: 'geojson-split',
        async closeBundle() {
            const definitions = countryDefinitions();
            for (const country of countries) {
                if (!Object.hasOwn(definitions, country)) throw new Error(`Unknown build country: ${country}.`);
            }
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.rmSync(outDir, { recursive: true, force: true });
            fs.mkdirSync(outDir, { recursive: true });

            const manifest: Record<string, { states: string[]; hasAdm0: boolean; hasAdm1: boolean; hasAdm2: boolean; sources: Record<string, ReturnType<typeof geoJsonSource>> }> = preserveOtherCountries ? extractGeoJsonArchives(outDir, countries) : {};

            const fetchAndCache = async (url: string, cachePath: string, allowMissing = false): Promise<string> => {
                if (fs.existsSync(cachePath)) {
                    return fs.readFileSync(cachePath, 'utf8');
                }
                console.log(`split-geojson: Baixando de ${url}...`);

                const response = await fetch(url);
                if (allowMissing && response.status === 404) return 'null';
                if (!response.ok) {
                    throw new Error(`Erro ao baixar ${url}: ${response.statusText}`);
                }

                const data = await response.text();
                fs.writeFileSync(cachePath, data);
                return data;
            };

            const getSource = async (countryCode: string, admLevel: string) => {
                const metaCachePath = path.join(cacheDir, `${countryCode}-${admLevel}-meta.json`);
                const apiUrl = `https://www.geoboundaries.org/api/current/gbOpen/${countryCode}/${admLevel}/`;

                const meta = JSON.parse(await fetchAndCache(apiUrl, metaCachePath, admLevel !== 'ADM0'));
                const resolvedMeta = Array.isArray(meta) ? meta[0] : meta;
                if (!resolvedMeta && admLevel !== 'ADM0') return null;
                const url = resolvedMeta?.simplifiedGeometryGeoJSON || resolvedMeta?.gjDownloadURL;
                if (!url) throw new Error(`Missing download URL for ${countryCode} ${admLevel}.`);
                return geoJsonSource(resolvedMeta);
            };

            const cleanStateCode = (stateFeature: any, countryCode: string): string => {
                const props = stateFeature.properties || {};
                const shapeIso = props.shapeISO;
                const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const definition = definitions[countryCode];
                if (definition?.states) {
                    const candidates = { ...Object.fromEntries(Object.entries(definition.states).map(([code, name]) => [name as string, code])), ...definition.aliases };
                    const match = Object.entries(candidates).find(([name]) => normalize(name) === normalize(props.shapeName || ''));
                    if (match) return match[1] as string;
                }

                if (shapeIso && shapeIso !== 'None' && shapeIso !== countryCode) {
                    if (shapeIso.includes('-')) {
                        return shapeIso.split('-').slice(1).join('-').toUpperCase();
                    }
                    return shapeIso.toUpperCase();
                }

                const name = props.shapeName;
                if (name && name !== 'None') {
                    return name.normalize("NFD")
                        .replace(/[\u0300-\u036f]/g, "")
                        .replace(/[^a-zA-Z0-9]/g, "-")
                        .toUpperCase();
                }

                return 'UNKNOWN';
            };

            for (const countryRaw of countries) {
                const countryCode = countryRaw.toUpperCase();
                const countryDir = path.join(outDir, countryCode);
                fs.mkdirSync(countryDir, { recursive: true });

                console.log(`\n================================================`);
                console.log(`split-geojson: Iniciando processamento para: ${countryCode}`);
                console.log(`================================================`);



                // Resolve os caminhos oficiais de download via API
                const adm0 = await getSource(countryCode, 'ADM0');
                const adm1 = await getSource(countryCode, 'ADM1');
                const adm2 = await getSource(countryCode, 'ADM2');
                const urlAdm0 = adm0?.download;
                const urlAdm1 = adm1?.download;
                const urlAdm2 = adm2?.download;

                manifest[countryCode] = {
                    states: [], hasAdm0: true, hasAdm1: Boolean(urlAdm1), hasAdm2: Boolean(urlAdm2),
                    sources: { ...(adm0 && { ADM0: adm0 }), ...(adm1 && { ADM1: adm1 }), ...(adm2 && { ADM2: adm2 }) },
                };

                // Baixa e processa ADM0
                if (urlAdm0) {
                    const cacheFile = path.join(cacheDir, `${countryCode}-ADM0.geojson`);
                    const rawContent = await fetchAndCache(urlAdm0, cacheFile);

                    const destPath = path.join(countryDir, 'adm0.geojson');
                    fs.writeFileSync(destPath, rawContent);
                    console.log(`split-geojson: ADM0 salvo para ${countryCode}`);
                }

                // Baixa e processa ADM1
                let adm1Geojson: any = null;
                if (urlAdm1) {
                    const cacheFile = path.join(cacheDir, `${countryCode}-ADM1.geojson`);
                    const rawContent = await fetchAndCache(urlAdm1, cacheFile);
                    adm1Geojson = readGeometry(rawContent, countryCode, 1);

                    const destPath = path.join(countryDir, 'adm1.geojson');
                    fs.writeFileSync(destPath, JSON.stringify(adm1Geojson));
                    console.log(`split-geojson: ADM1 salvo para ${countryCode}`);
                }

                // Baixa, processa e fatia o ADM2
                if (urlAdm2) {
                    const cacheFile = path.join(cacheDir, `${countryCode}-ADM2.geojson`);
                    const rawContent = await fetchAndCache(urlAdm2, cacheFile);
                    const adm2Geojson = readGeometry(rawContent, countryCode, 2);

                    // Executa o mapeamento espacial apenas se tivermos os estados (ADM1) carregados
                    if (adm1Geojson && adm1Geojson.features && adm2Geojson.features) {
                        const groupedFeatures: Record<string, any[]> = {};
                        const unmatched = [];
                        const config = definitions[countryCode];
                        const dynamicCodes = config?.states ? null : new Map(Object.entries(
                            definitionFromFeatures(countryCode, adm1Geojson.features, cacheDir, config?.className).stateIds,
                        ).map(([code, id]) => [id, code]));

                        console.log(`split-geojson: Mapeando espacialmente ${adm2Geojson.features.length} municípios contra os estados de ${countryCode}...`);

                        for (const municipality of adm2Geojson.features) {
                            if (!municipality.geometry) continue;

                            const centroidPoint = centroid(municipality);
                            const parentFor = (point: any) => adm1Geojson.features.find((state: any) =>
                                state.geometry && booleanPointInPolygon(point, state));
                            const parent = parentFor(centroidPoint) ?? parentFor(pointOnFeature(municipality));
                            const assignedStateCode = parent && (dynamicCodes
                                ? dynamicCodes.get(parent.properties.shapeID)
                                : cleanStateCode(parent, countryCode));
                            if (!assignedStateCode || assignedStateCode === 'UNKNOWN') {
                                unmatched.push(municipality);
                                continue;
                            }

                            if (!groupedFeatures[assignedStateCode]) {
                                groupedFeatures[assignedStateCode] = [];
                            }
                            groupedFeatures[assignedStateCode].push(municipality);
                        }

                        if (unmatched.length) {
                            console.warn(`split-geojson: ${countryCode}: ${unmatched.length} ADM2 features could not be assigned to an ADM1 boundary.`);
                            fs.writeFileSync(path.join(countryDir, 'adm2.geojson'), JSON.stringify({
                                type: 'FeatureCollection', features: unmatched,
                            }));
                        }

                        let count = 0;
                        for (const [stateCode, features] of Object.entries(groupedFeatures)) {
                            if (stateCode === 'UNKNOWN') continue;

                            const stateDir = path.join(countryDir, stateCode);
                            fs.mkdirSync(stateDir, { recursive: true });

                            const stateGeoJSON = {
                                type: 'FeatureCollection',
                                features: features
                            };

                            const destPath = path.join(stateDir, 'adm2.geojson');
                            fs.writeFileSync(destPath, JSON.stringify(stateGeoJSON));

                            manifest[countryCode].states.push(stateCode);
                            count++;
                        }

                        manifest[countryCode].states.sort();

                        console.log(`split-geojson: ADM2 fatiado em ${count} estados válidos para o país ${countryCode}`);
                    } else {
                        console.warn(`split-geojson: Ignorando o fatiamento de ADM2 de ${countryCode} pois o ADM1 correspondente não está disponível.`);
                    }
                }
            }

            // Gera o arquivo de manifesto na raiz da pasta de saída
            const manifestPath = path.join(outDir, 'manifest.json');
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
            await simplifyGeometryDirectory(path.resolve(outDir));
            await rebuildGeoJsonMetadata(path.resolve(outDir), { metadataDirectory: path.resolve(cacheDir) });
            console.log(`\n================================================`);
            console.log(`split-geojson: manifest.json gerado com sucesso!`);
            console.log(`================================================\n`);
        },
    };
}
