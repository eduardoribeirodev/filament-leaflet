<?php

namespace EduardoRibeiroDev\FilamentLeaflet\Fields;

use Closure;
use EduardoRibeiroDev\FilamentLeaflet\Concerns\HasMapState;
use EduardoRibeiroDev\FilamentLeaflet\ValueObjects\GeoJson;
use Filament\Forms\Components\Field;
use InvalidArgumentException;
use JsonException;

class GeoJsonPicker extends Field
{
    use HasMapState {
        getMapData as getStateMapData;
    }

    protected string $view = 'filament-leaflet::fields.map-picker';

    protected function setUp(): void
    {
        parent::setUp();

        $this->height(284);
        $this->afterStateHydrated(function (self $component): void {
            $state = $component->getState();

            if ($state !== null) {
                $component->state(GeoJson::fromInline($state)->toArray());
            }
        });

        $this->rule(fn(): Closure => function (string $attribute, mixed $value, Closure $fail): void {
            if ($value === null) {
                return;
            }

            try {
                $collection = GeoJson::fromInline($value);
            } catch (InvalidArgumentException | JsonException | \TypeError) {
                $fail(__('filament-leaflet::validation.geojson'));

                return;
            }

            if ($this->isRequired() && $collection->features() === []) {
                $fail('validation.required')->translate();
            }
        });
    }

    protected function getMapCenter(): array
    {
        return $this->getParentMapCenter();
    }

    public function getMapData(): array
    {
        $config = $this->getStateMapData();
        $config['state']['geoJsonEditor'] = true;

        foreach ($config['mapControls']['drawControls'] as $key => $enabled) {
            $config['mapControls']['drawControls'][$key] = $enabled
                && !$config['state']['disabled']
                && !in_array($key, ['drawText', 'cutPolygon', 'rotateMode'], true);
        }

        return $config;
    }
}
