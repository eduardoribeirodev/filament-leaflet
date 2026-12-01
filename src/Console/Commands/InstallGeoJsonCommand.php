<?php

namespace EduardoRibeiroDev\FilamentLeaflet\Console\Commands;

use Composer\InstalledVersions;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Http;
use RuntimeException;
use Throwable;
use ZipArchive;

use function Laravel\Prompts\multiselect;

class InstallGeoJsonCommand extends Command
{
    protected $signature = 'filament-leaflet:install-geojson
                            {--all : Install all available countries without prompting}
                            {--contries= : Install comma-separated ISO3 country codes}
                            {--from= : Read ZIPs and checksums from a local directory}';

    protected $description = 'Install GeoJSON files for selected countries.';

    public function handle(): int
    {
        try {
            $base = dirname(__DIR__, 3) . '/dist/geojson';
            $manifest = json_decode(File::get("$base/manifest.json"), true, 512, JSON_THROW_ON_ERROR);
            $geometry = json_decode(File::get("$base/geometry.json"), true, 512, JSON_THROW_ON_ERROR);
            $countries = array_keys($manifest);
            $selection = $this->option('contries');
            $selected = $selection === null ? [] : array_map(
                fn (string $code): string => strtoupper(trim($code)),
                explode(',', $selection),
            );

            if ($this->option('all') && $selection !== null) {
                throw new RuntimeException('Use either --all or --contries.');
            }

            if ($selected === []) {
                $selected = $this->option('all') ? $countries : multiselect(
                    label: 'Which countries do you want to install GeoJSON files for?',
                    options: array_combine($countries, $countries),
                    hint: 'Includes all available administrative levels for each selected country.',
                    required: true,
                );
            }

            if (in_array('', $selected, true)) {
                throw new RuntimeException('Provide a comma-separated list of ISO3 codes with --contries.');
            }

            $selected = array_unique($selected);
            foreach ($selected as $country) {
                if (!in_array($country, $countries, true)) {
                    throw new RuntimeException("Unknown GeoJSON country: $country.");
                }
            }

            if (!class_exists(ZipArchive::class)) {
                throw new RuntimeException('Enable the PHP zip extension to install GeoJSON archives.');
            }

            $source = $this->option('from');
            $url = $source === null ? $this->releaseUrl() : null;

            foreach ($selected as $country) {
                $this->info("Installing GeoJSON files for $country...");
                $paths = array_values(array_filter(array_keys($geometry), fn(string $path): bool => str_starts_with($path, "$country/")));

                if ($paths === []) {
                    throw new RuntimeException("No GeoJSON files are indexed for $country.");
                }

                $tilePaths = [];
                foreach ($paths as $path) {
                    $tiles = $geometry[$path]['tiles'] ?? null;
                    if ($tiles === null) {
                        continue;
                    }
                    foreach (array_filter([$tiles, $tiles['detail'] ?? null]) as $grid) {
                        $directory = substr($path, 0, -strlen('.geojson')) . ".tiles/{$grid['zoom']}";
                        foreach ($grid['columns'] as $column => $rows) {
                            foreach ($rows as $row) {
                                $tilePaths[] = "$directory/$column/$row.geojson";
                            }
                        }
                    }
                }

                $paths = [...$paths, ...$tilePaths, "$country/administrative-geometry.json"];
                $checksum = $manifest[$country]['sha256'] ?? null;
                if (!is_string($checksum) || !preg_match('/^[a-f0-9]{64}$/D', $checksum)) {
                    throw new RuntimeException("Missing or invalid SHA-256 checksum in the manifest for $country.");
                }

                $this->installCountry($country, $paths, $checksum, $source, $url);
            }
        } catch (Throwable $exception) {
            $this->error('Could not install GeoJSON files: ' . $exception->getMessage());

            return self::FAILURE;
        }

        $this->info('All selected GeoJSON files installed successfully.');

        return self::SUCCESS;
    }

    private function releaseUrl(): string
    {
        $tag = InstalledVersions::getPrettyVersion('eduardoribeirodev/filament-leaflet');
        if ($tag === null || !preg_match('/^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/D', $tag)) {
            throw new RuntimeException('Install a tagged package release or supply a local archive directory with --from.');
        }

        return 'https://github.com/eduardoribeirodev/filament-leaflet/releases/download/' . rawurlencode($tag);
    }

    private function installCountry(string $country, array $paths, string $checksum, ?string $source, ?string $url): void
    {
        $public = public_path('vendor/filament-leaflet/geojson');
        $staging = dirname($public) . '/.geojson-' . bin2hex(random_bytes(8));
        File::ensureDirectoryExists($staging);

        try {
            $archive = "$staging/$country.zip";
            if ($source !== null) {
                $archive = rtrim($source, '/\\') . "/$country.zip";
            } else {
                Http::connectTimeout(10)
                    ->timeout(120)
                    ->withOptions(['sink' => $archive])
                    ->get("$url/$country.zip")
                    ->throw();
            }

            $archiveChecksum = File::isFile($archive) ? hash_file('sha256', $archive) : false;
            if ($archiveChecksum === false || !hash_equals($checksum, $archiveChecksum)) {
                throw new RuntimeException("Invalid archive or SHA-256 checksum for $country.");
            }

            $this->extract($archive, $paths, $staging);
            $this->publishCountry($country, $staging, $public);
        } finally {
            if (!File::isDirectory("$staging/previous")) {
                File::deleteDirectory($staging);
            }
        }
    }

    private function extract(string $archive, array $paths, string $staging): void
    {
        $zip = new ZipArchive;
        if ($zip->open($archive, ZipArchive::RDONLY) !== true) {
            throw new RuntimeException("Could not open $archive.");
        }

        try {
            if ($zip->numFiles !== count($paths)) {
                throw new RuntimeException("Unexpected file count in $archive.");
            }

            foreach ($paths as $path) {
                $entry = $zip->statName($path);
                $stream = $zip->getStream($path);

                if ($entry === false || $stream === false) {
                    throw new RuntimeException("Missing $path in $archive.");
                }

                try {
                    $destination = "$staging/$path";
                    File::ensureDirectoryExists(dirname($destination));

                    if (file_put_contents($destination, $stream) !== $entry['size']) {
                        throw new RuntimeException("Could not extract $path.");
                    }
                } finally {
                    fclose($stream);
                }
            }
        } finally {
            $zip->close();
        }
    }

    private function publishCountry(string $country, string $staging, string $public): void
    {
        File::ensureDirectoryExists($public);
        $lock = fopen(dirname($public) . '/.geojson.lock', 'c');
        if ($lock === false) {
            throw new RuntimeException('Could not open the GeoJSON installation lock.');
        }

        try {
            if (!flock($lock, LOCK_EX)) {
                throw new RuntimeException('Could not acquire the GeoJSON installation lock.');
            }

            $destination = "$public/$country";
            $backup = "$staging/previous";
            $replacing = File::isDirectory($destination);

            if ($replacing && !rename($destination, $backup)) {
                throw new RuntimeException("Could not stage the previous $country installation.");
            }

            if (!@rename("$staging/$country", $destination)) {
                if ($replacing && !@rename($backup, $destination)) {
                    throw new RuntimeException("Could not restore $destination. The previous files are at $backup.");
                }
                throw new RuntimeException("Could not publish GeoJSON for $country.");
            }

            if ($replacing) {
                File::deleteDirectory($backup);
            }
        } finally {
            fclose($lock);
        }
    }
}
