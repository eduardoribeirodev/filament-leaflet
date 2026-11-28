<?php

namespace EduardoRibeiroDev\FilamentLeaflet;

use EduardoRibeiroDev\FilamentLeaflet\Console\Commands\InstallGeoJsonCommand;
use EduardoRibeiroDev\FilamentLeaflet\Console\Commands\MakeWidgetCommand;
use Spatie\LaravelPackageTools\Package;
use Spatie\LaravelPackageTools\PackageServiceProvider;
use Filament\Support\Facades\FilamentAsset;
use Filament\Support\Assets\Css;
use Filament\Support\Assets\Asset;
use Filament\Support\Assets\AlpineComponent;
use Illuminate\Support\Facades\Lang;

class FilamentLeafletServiceProvider extends PackageServiceProvider
{
    public function configurePackage(Package $package): void
    {
        $package
            ->name('filament-leaflet')
            ->hasConfigFile('filament-leaflet')
            ->hasTranslations()
            ->hasCommands([
                InstallGeoJsonCommand::class,
                MakeWidgetCommand::class
            ])
            ->hasViews();
    }

    public function packageBooted(): void
    {
        $this->loadTranslationsFrom(__DIR__ . '/../resources/lang', 'filament-leaflet');

        $this->publishes([
            __DIR__ . '/../resources/lang' => $this->app->langPath('/vendor/filament-leaflet'),
        ], 'filament-leaflet-translations');

        $this->publishes([
            __DIR__ . '/../resources/views' => resource_path('views/vendor/filament-leaflet'),
        ], 'filament-leaflet-views');

        $this->publishes([
            __DIR__ . '/../config/filament-leaflet.php' => config_path('filament-leaflet.php'),
        ], 'filament-leaflet-config');

        FilamentAsset::registerScriptData([
            'translations' => Lang::get('filament-leaflet::map-controls'),
            'language' => Lang::getLocale(),
        ]);

        FilamentAsset::register(
            $this->getAssets(),
            $this->getAssetPackageName()
        );
    }

    protected function getAssetPackageName(): ?string
    {
        return 'eduardoribeirodev/filament-leaflet';
    }

    /**
     * @return array<Asset>
     */
    protected function getAssets(): array
    {
        return [
            Css::make('leaflet', __DIR__ . '/../dist/map/leaflet-map.css')->loadedOnRequest(),
            AlpineComponent::make('leaflet-map-field', __DIR__ . '/../dist/map/leaflet-map-field.js'),
            AlpineComponent::make('leaflet-map-entry', __DIR__ . '/../dist/map/leaflet-map-entry.js'),
            AlpineComponent::make('leaflet-map-column', __DIR__ . '/../dist/map/leaflet-map-column.js'),
            AlpineComponent::make('leaflet-map-widget', __DIR__ . '/../dist/map/leaflet-map-widget.js'),
            AlpineComponent::make('leaflet-map-core', __DIR__ . '/../dist/map/leaflet-map-core.js'),
        ];
    }
}
