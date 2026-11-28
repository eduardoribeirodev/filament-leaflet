<?php

require __DIR__ . '/../vendor/autoload.php';

use EduardoRibeiroDev\FilamentLeaflet\Infolists\MapEntry;
use EduardoRibeiroDev\FilamentLeaflet\Layers\Boundaries\Boundary;
use EduardoRibeiroDev\FilamentLeaflet\ValueObjects\GeoJson;
use Illuminate\Config\Repository;
use Illuminate\Container\Container;
use Illuminate\Database\Eloquent\Model;

$app = new Container();
Container::setInstance($app);
$app->instance('config', new Repository());

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

$record = new class extends Model
{
    protected $casts = ['geojson' => GeoJson::class];
};

$json = '{"type":"Feature","id":"area","properties":{"name":"Territory"},"geometry":{"type":"Polygon","coordinates":[[[-57,-15],[-56,-15],[-56,-14],[-57,-15]],[[-56.7,-14.9],[-56.5,-14.9],[-56.5,-14.8],[-56.7,-14.9]]]}}';
$record->geojson = $json;
$written = $record->getAttributes();
$record->setRawAttributes($written);
$value = $record->geojson;

check($value instanceof GeoJson && $value->isInline(), 'The cast must hydrate an inline collection.');
check($value->getFilePath() === null, 'Inline GeoJSON has no file path.');
$feature = $value->features()[0];
check($feature['id'] === 'area' && $feature['geometry']['type'] === 'Polygon', 'The cast must preserve feature identity and type.');
check($feature['geometry']['coordinates'][1][0] === [-56.7, -14.9], 'The cast must preserve holes and coordinate order.');
check(json_decode($written['geojson'], true)['type'] === 'FeatureCollection', 'The cast must persist a GeoJSON object.');
$source = Boundary::fromRecord($record)->getSource();
check($source === ['type' => 'inline', 'value' => $value->toArray()], 'A Boundary must read an inline cast directly.');

$entry = new class('geojson') extends MapEntry
{
    public mixed $testState;

    public function getState(): mixed
    {
        return $this->testState;
    }

    public function getDrawingLayer(): Boundary
    {
        return $this->getLayers()[0];
    }
};
$entry->testState = $json;
check($entry->getDrawingLayer()->getSource() == $source, 'A map entry must display a GeoJSON attribute without a conversion callback.');

$record->geojson = ['type' => 'FeatureCollection', 'features' => []];
check($record->geojson->features() === [], 'Removing all drawings must persist an empty collection.');
$record->geojson = null;
check($record->geojson === null, 'A null column must remain null.');

$fileReference = '{"file_path":"https://example.test/territory.geojson","disk":"stored"}';
$record->setRawAttributes(['geojson' => $fileReference]);
check(!$record->geojson->isInline(), 'A legacy value must still load as a file reference.');
check(Boundary::fromRecord($record)->getSource() === [
    'type' => 'url',
    'value' => 'https://example.test/territory.geojson',
], 'A legacy URL must still be a URL source.');
$legacyCast = GeoJson::castUsing(['configured']);
$legacy = $legacyCast->get($record, 'geojson', $fileReference, []);
check($legacy->getDisk() === 'configured', 'The cast argument must still override the stored disk.');
check(json_decode($legacyCast->set($record, 'geojson', $legacy, [])['geojson'], true) === [
    'file_path' => 'https://example.test/territory.geojson',
    'disk' => 'configured',
], 'The legacy file reference must still use its original storage shape.');
check(Boundary::make()->fromGeoJson(json_decode($json))->getSource() == $source, 'Decoded GeoJSON objects must render inline.');

try {
    GeoJson::fromArray(['type' => 'Point', 'coordinates' => ['invalid', 0]]);
    throw new RuntimeException('Malformed coordinates must be rejected.');
} catch (InvalidArgumentException) {
    // Expected.
}

echo "GeoJSON drawing persistence checks passed.\n";
