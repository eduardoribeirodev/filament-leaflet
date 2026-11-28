@props([
    'config',
    'widget',
    'entry',
    'field',
    'column',
])

@php
    use Filament\Support\Facades\FilamentAsset;
    use Illuminate\Support\Js;
    [$mapAsset, $mapFactory] = match(true) {
        isset($field) => ['leaflet-map-field', 'leafletMapField'],
        isset($entry) => ['leaflet-map-entry', 'leafletMapEntry'],
        isset($widget) => ['leaflet-map-widget', 'leafletMapWidget'],
        isset($column) => ['leaflet-map-column', 'leafletMapColumn'],
    };
@endphp

<div
    wire:ignore
    x-load
    x-load-src="{{ FilamentAsset::getAlpineComponentSrc($mapAsset, 'eduardoribeirodev/filament-leaflet') }}"
    x-load-css="[@js(FilamentAsset::getStyleHref('leaflet', 'eduardoribeirodev/filament-leaflet'))]"
    x-data="{{ $mapFactory }}(
        $wire,
        {{ Js::from($config) }},
    )"
    {{
        $attributes->style([
            "height: {$config['mapHeight']}px",
            "width: 100%",
            "overflow: hidden"
        ])
    }}
>
    <div id="{{ $config['mapId'] }}"></div>

    @push('styles')
        <style>
            {!! $config['customStyles'] !!}
        </style>
    @endpush


    @push('scripts')
        <script>
            {!! $config['customScripts'] !!}
        </script>
    @endpush
    
</div>