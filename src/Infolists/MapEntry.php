<?php

namespace EduardoRibeiroDev\FilamentLeaflet\Infolists;

use EduardoRibeiroDev\FilamentLeaflet\Concerns\HasMapState;
use EduardoRibeiroDev\FilamentLeaflet\Layers\Boundaries\Boundary;
use EduardoRibeiroDev\FilamentLeaflet\ValueObjects\GeoJson;
use Filament\Infolists\Components\Entry;
use InvalidArgumentException;
use JsonException;

class MapEntry extends Entry
{
    use HasMapState {
        getMapCenter as getStateMapCenter;
        getMapData as getStateMapData;
        getLayers as getStateLayers;
    }
    protected string $view = 'filament-leaflet::infolists.map-entry';

    protected function getLayers(): array
    {
        $layers = $this->getStateLayers();
        $geoJson = $this->getGeoJsonState();

        if ($geoJson !== null) {
            $layers[] = Boundary::make()->fromGeoJson($geoJson);
        }

        return $layers;
    }

    protected function getMapCenter(): array
    {
        return $this->getGeoJsonState() === null ? $this->getStateMapCenter() : $this->getParentMapCenter();
    }

    public function getMapData(): array
    {
        $config = $this->getStateMapData();

        if ($this->getGeoJsonState() !== null) {
            $config['state']['state'] = null;
        }

        return $config;
    }

    private function getGeoJsonState(): ?GeoJson
    {
        $state = $this->getState();

        if ($state instanceof GeoJson) {
            return $state->isInline() ? $state : null;
        }

        if (!is_string($state) && !isset(((array) $state)['type'])) {
            return null;
        }

        try {
            return GeoJson::fromInline($state);
        } catch (InvalidArgumentException | JsonException) {
            return null;
        }
    }

    protected function setUp(): void
    {
        parent::setUp();
        $this->height(284);
        $this->recenterTimeout(5000);
        $this->state(fn($record, $component) => $record?->getAttribute($component->getName()));
    }
}
