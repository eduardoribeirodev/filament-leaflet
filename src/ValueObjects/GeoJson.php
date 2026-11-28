<?php

namespace EduardoRibeiroDev\FilamentLeaflet\ValueObjects;

use Illuminate\Contracts\Database\Eloquent\Castable;
use Illuminate\Contracts\Database\Eloquent\CastsAttributes;
use Illuminate\Contracts\Support\Arrayable;
use Illuminate\Database\Eloquent\Model;
use InvalidArgumentException;
use JsonSerializable;
use stdClass;

class GeoJson implements Arrayable, Castable, JsonSerializable
{
    protected ?array $inline = null;

    public function __construct(protected ?string $filePath, protected ?string $disk = null) {}

    public function filePath(string $filePath): static
    {
        $this->filePath = $filePath;
        $this->inline = null;

        return $this;
    }

    public function disk(?string $disk): static
    {
        $this->disk = $disk;

        return $this;
    }

    public function getFilePath(): ?string
    {
        return $this->filePath;
    }

    public function getDisk(): ?string
    {
        return $this->disk;
    }

    public function isInline(): bool
    {
        return $this->inline !== null;
    }

    public function features(): array
    {
        return $this->inline['features'] ?? [];
    }

    public function toArray(): array
    {
        return $this->inline ?? array_filter(
            ['file_path' => $this->filePath, 'disk' => $this->disk],
            fn ($value) => $value !== null,
        );
    }

    public function jsonSerialize(): array
    {
        return $this->toArray();
    }

    public static function fromArray(array $data, ?string $disk = null): ?static
    {
        if (isset($data['type'])) {
            return static::fromInline($data);
        }

        return isset($data['file_path']) ? new static($data['file_path'], $disk ?? $data['disk'] ?? null) : null;
    }

    public static function fromInline(array|string|stdClass|self $data): static
    {
        if ($data instanceof static && $data->isInline()) {
            return $data;
        }

        if ($data instanceof self) {
            $data = $data->toArray();
        } elseif (is_string($data)) {
            $data = json_decode($data, flags: JSON_THROW_ON_ERROR);
        }

        $data = (array) $data;

        if (($data['type'] ?? null) !== 'FeatureCollection') {
            $feature = ($data['type'] ?? null) === 'Feature'
                ? $data
                : ['type' => 'Feature', 'geometry' => $data, 'properties' => null];
            $data = ['type' => 'FeatureCollection', 'features' => [$feature]];
        }

        if (!is_array($data['features'] ?? null) || !array_is_list($data['features'])) {
            throw new InvalidArgumentException('Invalid GeoJSON feature collection.');
        }

        $data['features'] = array_map(fn ($feature) => self::normalizeFeature((array) $feature), $data['features']);
        $instance = new static(null);
        $instance->inline = $data;

        return $instance;
    }

    public static function castUsing(array $arguments): CastsAttributes
    {
        return new class($arguments[0] ?? null) implements CastsAttributes
        {
            public function __construct(private ?string $disk) {}

            public function get(Model $model, string $key, mixed $value, array $attributes): ?GeoJson
            {
                $data = is_string($value) ? json_decode($value) : $value;

                return is_array($data) || $data instanceof stdClass
                    ? GeoJson::fromArray((array) $data, $this->disk)
                    : null;
            }

            public function set(Model $model, string $key, mixed $value, array $attributes): array
            {
                if ($value === null) {
                    return [$key => null];
                }

                if (is_string($value)) {
                    $value = json_decode($value, flags: JSON_THROW_ON_ERROR);
                }

                if (is_array($value) || $value instanceof stdClass) {
                    $value = GeoJson::fromArray((array) $value, $this->disk);
                }

                if (!$value instanceof GeoJson) {
                    throw new InvalidArgumentException('Expected GeoJSON data or a GeoJson file reference.');
                }

                return [$key => json_encode($value, JSON_THROW_ON_ERROR)];
            }
        };
    }

    private static function normalizeFeature(array $feature): array
    {
        $geometry = $feature['geometry'] ?? null;
        $properties = $feature['properties'] ?? null;
        $id = $feature['id'] ?? null;

        if (($feature['type'] ?? null) !== 'Feature'
            || !array_key_exists('geometry', $feature)
            || (
                $properties !== null && !is_object($properties)
                && (!is_array($properties) || ($properties !== [] && array_is_list($properties)))
            )
            || ($id !== null && !is_string($id) && !is_int($id) && !is_float($id))
        ) {
            throw new InvalidArgumentException('Invalid GeoJSON feature.');
        }

        if ($geometry !== null) {
            $feature['geometry'] = self::geometry((array) $geometry);
        }

        $feature['properties'] = $properties === [] ? (object) [] : $properties;

        return $feature;
    }

    private static function geometry(array $geometry): array
    {
        $type = $geometry['type'] ?? null;
        if ($type === 'GeometryCollection') {
            $geometries = $geometry['geometries'] ?? null;
            if (!is_array($geometries) || !array_is_list($geometries)) {
                throw new InvalidArgumentException('Invalid GeoJSON geometry collection.');
            }

            $geometry['geometries'] = array_map(fn($child) => self::geometry((array) $child), $geometries);

            return $geometry;
        }

        $structure = match ($type) {
            'Point' => [],
            'MultiPoint' => [1],
            'LineString' => [2],
            'MultiLineString' => [1, 2],
            'Polygon' => [1, 4],
            'MultiPolygon' => [1, 1, 4],
            default => throw new InvalidArgumentException('Unknown GeoJSON geometry type.'),
        };

        self::validateCoordinates($geometry['coordinates'] ?? null, $structure);

        return $geometry;
    }

    private static function validateCoordinates(mixed $coordinates, array $structure): void
    {
        if (
            !is_array($coordinates) || !array_is_list($coordinates)
            || count($coordinates) < ($structure[0] ?? 2)
        ) {
            throw new InvalidArgumentException('Invalid GeoJSON coordinates.');
        }

        if ($structure === []) {
            foreach ($coordinates as $ordinate) {
                if ((!is_int($ordinate) && !is_float($ordinate)) || !is_finite($ordinate)) {
                    throw new InvalidArgumentException('Invalid GeoJSON position.');
                }
            }

            return;
        }

        if ($structure === [4] && reset($coordinates) != end($coordinates)) {
            throw new InvalidArgumentException('A GeoJSON polygon ring must be closed.');
        }

        foreach ($coordinates as $child) {
            self::validateCoordinates($child, array_slice($structure, 1));
        }
    }
}
