import { useEffect, useMemo, useRef } from "react";
import type { CircleMarker as LeafletCircleMarker, Map as LeafletMap } from "leaflet";

export type GeographicDevice = {
  id: string;
  router_identity: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  maps_url?: string | null;
  city?: string | null;
  location_state?: string | null;
  // Posição resolvida no servidor pelo município (geocode com cache).
  // Nunca substitui a coordenada exata da RB; é aproximada por natureza.
  resolved_latitude?: number | null;
  resolved_longitude?: number | null;
  location_source?: "device" | "maps_url" | "geocode_cache" | "city_fallback" | "none" | undefined;
  unit_name?: string | null;
  state: "online" | "unstable" | "offline";
};

const HUB = {
  // Approximate city center for the company's registered municipality.
  latitude: -26.8985,
  longitude: -48.6541,
  label: "Manos Tech",
  city: "Navegantes - SC",
};

const CITY_FALLBACKS: Record<string, [number, number]> = {
  "balneario camboriu": [-26.9926, -48.6352],
  camboriu: [-27.0241, -48.6545],
  itajai: [-26.90722, -48.66055],
  joinville: [-26.3044, -48.8464],
  navegantes: [-26.8985, -48.6541],
};

function validCoordinates(latitude: number, longitude: number) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function hasExactCoordinates(device: GeographicDevice) {
  return (
    device.latitude != null &&
    device.longitude != null &&
    validCoordinates(Number(device.latitude), Number(device.longitude))
  );
}

function normalizeCity(city: string) {
  return city
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pt-BR")
    .replace(/\s*[-,/].*$/, "")
    .trim();
}

function cityCoordinates(city?: string | null): [number, number] | null {
  if (!city) return null;
  const normalized = normalizeCity(city);
  return CITY_FALLBACKS[normalized] ?? null;
}

function mapsUrlCoordinates(mapsUrl?: string | null): [number, number] | null {
  if (!mapsUrl) return null;
  try {
    const url = new URL(mapsUrl);
    const atCoordinates = url.pathname.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    const queryCoordinates = (
      url.searchParams.get("query") ??
      url.searchParams.get("q") ??
      ""
    ).match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    const match = atCoordinates ?? queryCoordinates;
    if (!match) return null;
    const point: [number, number] = [Number(match[1]), Number(match[2])];
    return validCoordinates(point[0], point[1]) ? point : null;
  } catch {
    return null;
  }
}

export function deviceCoordinates(device: GeographicDevice): [number, number] | null {
  if (hasExactCoordinates(device)) {
    return [Number(device.latitude), Number(device.longitude)];
  }
  const fromMapsUrl = mapsUrlCoordinates(device.maps_url);
  if (fromMapsUrl) return fromMapsUrl;
  if (
    device.resolved_latitude != null &&
    device.resolved_longitude != null &&
    validCoordinates(Number(device.resolved_latitude), Number(device.resolved_longitude))
  ) {
    return [Number(device.resolved_latitude), Number(device.resolved_longitude)];
  }
  return cityCoordinates(device.city);
}

function coordinates(device: GeographicDevice): [number, number] | null {
  return deviceCoordinates(device);
}

export function deviceLocationSource(device: GeographicDevice) {
  if (hasExactCoordinates(device)) return "device" as const;
  if (mapsUrlCoordinates(device.maps_url)) return "maps_url" as const;
  if (device.resolved_latitude != null && device.resolved_longitude != null) {
    return device.location_source ?? ("city_fallback" as const);
  }
  if (cityCoordinates(device.city)) return "city_fallback" as const;
  return "none" as const;
}

function hasPreciseLocation(device: GeographicDevice) {
  return hasExactCoordinates(device) || Boolean(mapsUrlCoordinates(device.maps_url));
}

function companyMarkerHtml() {
  return `<div class="hotspot-company-marker">
    <span class="hotspot-company-marker__icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 21h18M5 21V7l8-4v18M19 21V11l-6-4" />
        <path d="M8 9h2m-2 4h2m-2 4h2m6-2h2m-2 4h2" />
      </svg>
    </span>
    <strong>${HUB.label}</strong>
  </div>`;
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>'"]/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&#39;",
        '"': "&quot;",
      })[character] ?? character,
  );
}

export function HotspotGeographicMap({
  devices,
  selectedId,
  compact = false,
  radar = false,
  recenterSignal = 0,
  onSelect,
}: {
  devices: GeographicDevice[];
  selectedId?: string | null;
  compact?: boolean;
  // radar: quadrado (o pai recorta em círculo), sede no centro do
  // enquadramento, RBs espalhadas com rótulo, sem controles de zoom —
  // a varredura e os anéis são camadas do componente pai.
  radar?: boolean;
  // Incrementar recentraliza a vista (sede + todas as RBs) — botão
  // "Centralizar o radar" do componente pai.
  recenterSignal?: number;
  onSelect?: (id: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const markersRef = useRef<Map<string, LeafletCircleMarker>>(new Map());
  const onSelectRef = useRef(onSelect);
  const devicesRef = useRef(devices);
  const devicesKey = useMemo(
    () =>
      devices
        .map((device) => [
          device.id,
          device.latitude,
          device.longitude,
          device.resolved_latitude,
          device.resolved_longitude,
          device.city,
          device.state,
        ])
        .join("|"),
    [devices],
  );

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    devicesRef.current = devices;
  }, [devices]);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    const markers = markersRef.current;

    void import("leaflet").then((L) => {
      if (cancelled || !containerRef.current) return;
      mapRef.current?.remove();
      markers.clear();

      const map = L.map(containerRef.current, {
        zoomControl: !radar,
        attributionControl: !compact && !radar,
        scrollWheelZoom: !compact && !radar,
        dragging: true,
      });
      mapRef.current = map;

      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap",
      }).addTo(map);

      const located = devicesRef.current
        .map((device) => ({ device, point: coordinates(device) }))
        .filter((item): item is { device: GeographicDevice; point: [number, number] } =>
          Boolean(item.point),
        );

      const showHub = !compact || radar;
      const bounds: [number, number][] = showHub ? [[HUB.latitude, HUB.longitude]] : [];
      if (showHub) {
        const hubIcon = L.divIcon({
          className: "hotspot-company-marker-container",
          html: companyMarkerHtml(),
          iconSize: [150, 38],
          // Keep the company marker above a router if both share the same city coordinates.
          iconAnchor: [16, 50],
        });
        L.marker([HUB.latitude, HUB.longitude], { icon: hubIcon, zIndexOffset: 1000 })
          .addTo(map)
          .bindPopup(`<strong>${HUB.label}</strong><br>Sede · ${HUB.city}`);
      }

      // RBs no mesmo ponto (ex.: centro do município) ganham deslocamento
      // determinístico em anel — nenhuma fica 100% escondida sob outra,
      // e o ponto não muda a cada render.
      const pointCounts = new Map<string, number>();
      for (const { point } of located) {
        const key = `${point[0].toFixed(4)},${point[1].toFixed(4)}`;
        pointCounts.set(key, (pointCounts.get(key) ?? 0) + 1);
      }
      const pointSeen = new Map<string, number>();

      for (const { device, point: rawPoint } of located) {
        const key = `${rawPoint[0].toFixed(4)},${rawPoint[1].toFixed(4)}`;
        const totalAtPoint = pointCounts.get(key) ?? 1;
        const indexAtPoint = pointSeen.get(key) ?? 0;
        pointSeen.set(key, indexAtPoint + 1);
        const point: [number, number] =
          totalAtPoint > 1
            ? [
                rawPoint[0] + Math.sin((indexAtPoint / totalAtPoint) * Math.PI * 2) * 0.004,
                rawPoint[1] + Math.cos((indexAtPoint / totalAtPoint) * Math.PI * 2) * 0.004,
              ]
            : rawPoint;
        bounds.push(point);
        const color =
          device.state === "online"
            ? "#34d399"
            : device.state === "unstable"
              ? "#fbbf24"
              : "#fb7185";
        const marker = L.circleMarker(point, {
          radius: compact && !radar ? 8 : 9,
          color: "rgba(255,255,255,.95)",
          weight: 2,
          fillColor: color,
          fillOpacity: hasPreciseLocation(device) ? 1 : 0.75,
          dashArray: hasPreciseLocation(device) ? undefined : "3 3",
          className: "hotspot-router-dot",
        });
        marker
          .addTo(map)
          .bindTooltip(escapeHtml(device.router_identity), {
            permanent: !compact || radar,
            direction: "right",
            offset: [10, 0],
            opacity: 1,
            className: "hotspot-router-label",
          })
          .bindPopup(
            `<strong>${escapeHtml(device.unit_name || device.router_identity)}</strong><br>${escapeHtml(device.city || "Localização cadastrada")}${hasPreciseLocation(device) ? "" : "<br>Localização aproximada — centro do município"}`,
          );
        marker.on("click", () => onSelectRef.current?.(device.id));
        markers.set(device.id, marker);
      }

      if (compact && located[0]) {
        map.setView(located[0].point, 16);
      } else if (bounds.length > 1) {
        // No radar o recorte é um círculo inscrito no quadrado: padding
        // maior mantém os pontos longe das bordas do círculo.
        map.fitBounds(bounds, { padding: radar ? [64, 64] : [48, 48], maxZoom: 12 });
      } else {
        map.setView([HUB.latitude, HUB.longitude], 10);
      }
    });

    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      markers.clear();
    };
  }, [compact, radar, devicesKey]);

  useEffect(() => {
    // No radar, quem responde ao clique é o painel sobre o mapa — nada de
    // voar até a RB nem abrir popup por baixo do painel.
    if (radar) return;
    if (!selectedId) {
      if (compact || !mapRef.current) return;
      const points: [number, number][] = [[HUB.latitude, HUB.longitude]];
      for (const device of devicesRef.current) {
        const point = coordinates(device);
        if (point) points.push(point);
      }
      if (points.length > 1) {
        mapRef.current.fitBounds(points, { padding: [48, 48], maxZoom: 12 });
      }
      return;
    }
    const marker = markersRef.current.get(selectedId);
    if (!marker || !mapRef.current) return;
    mapRef.current.flyTo(
      marker.getLatLng(),
      compact ? 16 : Math.max(mapRef.current.getZoom(), 13),
      {
        duration: 0.6,
      },
    );
    marker.openPopup();
  }, [compact, radar, selectedId]);

  const firstRecenter = useRef(true);
  useEffect(() => {
    if (firstRecenter.current) {
      firstRecenter.current = false;
      return;
    }
    if (!radar || !mapRef.current) return;
    const points: [number, number][] = [[HUB.latitude, HUB.longitude]];
    for (const device of devicesRef.current) {
      const point = coordinates(device);
      if (point) points.push(point);
    }
    if (points.length > 1) {
      mapRef.current.fitBounds(points, { padding: [64, 64], maxZoom: 12 });
    } else {
      mapRef.current.setView([HUB.latitude, HUB.longitude], 10);
    }
  }, [radar, recenterSignal]);

  return (
    <div
      ref={containerRef}
      className={
        radar ? "aspect-square w-full" : compact ? "h-40 w-full" : "min-h-[min(58vh,520px)] w-full"
      }
      aria-label={radar ? "Radar da rede" : compact ? "Mapa da localização da RB" : "Mapa geográfico das RBs"}
    />
  );
}
