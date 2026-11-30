"use client";

import { useEffect, useRef, useState } from "react";
import "maplibre-gl/dist/maplibre-gl.css";
import type { CanvasSource, GeoJSONSource, Map as MapInstance } from "maplibre-gl";
import { RADAR_COLOURS, type Grid } from "@/lib/weather/nowcast";
import { circleRing } from "@/lib/weather/geo";
import { POOLS } from "@/lib/weather/pools";
import type { RadarBounds, Strike } from "@/lib/weather/types";

export type MapSpot = { lat: number; lon: number; id: string };

type Props = {
  bounds: RadarBounds;
  grid: Grid | null; // rain to draw (null = none)
  rainOpacity: number;
  strikes: (Strike & { fresh: boolean })[];
  spot: MapSpot;
  onPickPool: (id: string) => void;
};

const SIZE = 480;

// One reusable picture buffer: allocating a new one every animation frame strains phones.
let buffer: ImageData | null = null;

function paint(canvas: HTMLCanvasElement, grid: Grid | null, opacity: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, SIZE, SIZE);
  if (!grid) return;
  const image = (buffer ??= ctx.createImageData(SIZE, SIZE));
  image.data.fill(0);
  const alpha = Math.round(255 * opacity);
  for (let i = 0; i < grid.data.length; i++) {
    const level = grid.data[i];
    const o = i * 4;
    if (level < 0) {
      // Unknown: would have to come from beyond the radar picture.
      image.data[o] = 148;
      image.data[o + 1] = 163;
      image.data[o + 2] = 184;
      image.data[o + 3] = 70;
    } else if (level >= 1) {
      const c = RADAR_COLOURS[Math.min(RADAR_COLOURS.length, Math.round(level)) - 1];
      image.data[o] = c[0];
      image.data[o + 1] = c[1];
      image.data[o + 2] = c[2];
      image.data[o + 3] = alpha;
    }
  }
  ctx.putImageData(image, 0, 0);
}

function strikeData(strikes: Props["strikes"]): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: strikes.map((s) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      properties: { kind: s.type, fresh: s.fresh ? 1 : 0 },
    })),
  };
}

function spotData(spot: MapSpot): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      ...[5, 10].map<GeoJSON.Feature>((km) => ({
        type: "Feature",
        geometry: { type: "LineString", coordinates: circleRing(spot.lat, spot.lon, km) },
        properties: {},
      })),
      { type: "Feature", geometry: { type: "Point", coordinates: [spot.lon, spot.lat] }, properties: {} },
    ],
  };
}

export default function WeatherMap({ bounds, grid, rainOpacity, strikes, spot, onPickPool }: Props) {
  const holder = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapInstance | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const pickRef = useRef(onPickPool);
  pickRef.current = onPickPool;
  const startRef = useRef({ bounds, spot });

  useEffect(() => {
    let cancelled = false;
    let map: MapInstance | null = null;

    (async () => {
      try {
        const maplibre = (await import("maplibre-gl")).default;
        if (cancelled || !holder.current) return;
        const { bounds: b, spot: s } = startRef.current;
        map = new maplibre.Map({
          container: holder.current,
          style: "https://tiles.openfreemap.org/styles/dark", // free, no key
          center: [103.82, 1.355],
          zoom: 9.4,
          minZoom: 6.5,
          maxZoom: 13,
          // iPhones report 3x screens; drawing at 2x looks the same and uses far less memory.
          pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          dragRotate: false,
          pitchWithRotate: false,
          attributionControl: { compact: true, customAttribution: "Radar & lightning © NEA / MSS via data.gov.sg" },
        });
        map.touchZoomRotate.disableRotation();
        map.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
        const instance = map;

        map.on("load", () => {
          if (cancelled) return;
          const canvas = document.createElement("canvas");
          canvas.width = SIZE;
          canvas.height = SIZE;
          canvasRef.current = canvas;

          instance.addSource("radar", {
            type: "canvas",
            canvas,
            animate: false,
            coordinates: [
              [b.west, b.north],
              [b.east, b.north],
              [b.east, b.south],
              [b.west, b.south],
            ],
          });
          instance.addLayer({
            id: "radar",
            type: "raster",
            source: "radar",
            paint: { "raster-opacity": 0.85, "raster-fade-duration": 0, "raster-resampling": "nearest" },
          });

          instance.addSource("spot", { type: "geojson", data: spotData(s) });
          instance.addLayer({
            id: "spot-rings",
            type: "line",
            source: "spot",
            filter: ["==", ["geometry-type"], "LineString"],
            paint: { "line-color": "#ffffff", "line-opacity": 0.4, "line-width": 1, "line-dasharray": [3, 3] },
          });

          instance.addSource("pools", {
            type: "geojson",
            data: {
              type: "FeatureCollection",
              features: POOLS.map((p) => ({
                type: "Feature",
                geometry: { type: "Point", coordinates: [p.lon, p.lat] },
                properties: { id: p.id },
              })),
            },
          });
          instance.addLayer({
            id: "pools",
            type: "circle",
            source: "pools",
            paint: {
              "circle-radius": 3.5,
              "circle-color": "#38BDF8",
              "circle-stroke-width": 1,
              "circle-stroke-color": "#ffffff",
            },
          });

          instance.addSource("strikes", { type: "geojson", data: strikeData([]) });
          instance.addLayer({
            id: "strikes",
            type: "circle",
            source: "strikes",
            paint: {
              // Cloud-to-ground: big and yellow. Cloud-to-cloud: small and violet.
              "circle-radius": ["case", ["==", ["get", "kind"], "G"], 6, 4],
              "circle-color": ["case", ["==", ["get", "kind"], "G"], "#FDE047", "#C4B5FD"],
              "circle-opacity": ["case", ["==", ["get", "fresh"], 1], 1, 0.4],
              "circle-stroke-width": 1,
              "circle-stroke-color": "#111827",
            },
          });

          instance.addLayer({
            id: "spot-point",
            type: "circle",
            source: "spot",
            filter: ["==", ["geometry-type"], "Point"],
            paint: {
              "circle-radius": 7,
              "circle-color": "#F97316",
              "circle-stroke-width": 2.5,
              "circle-stroke-color": "#ffffff",
            },
          });

          // Bigger finger target than the dot itself.
          instance.on("click", (e) => {
            const hit = instance.queryRenderedFeatures(
              [
                [e.point.x - 12, e.point.y - 12],
                [e.point.x + 12, e.point.y + 12],
              ],
              { layers: ["pools"] }
            )[0];
            if (hit?.properties?.id) pickRef.current(String(hit.properties.id));
          });

          // Start the map credits folded behind the (i) button so they don't cover the rain.
          holder.current?.querySelector("details.maplibregl-compact")?.removeAttribute("open");
          holder.current?.querySelector(".maplibregl-compact")?.classList.remove("maplibregl-compact-show");

          setReady(true);
        });
        mapRef.current = map;
      } catch (err) {
        console.error("[weather map]", err);
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
      map?.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const canvas = canvasRef.current;
    if (!ready || !map || !canvas) return;
    paint(canvas, grid, rainOpacity);
    const source = map.getSource("radar") as CanvasSource | undefined;
    // play + pause = "upload this canvas once".
    source?.play();
    source?.pause();
    map.triggerRepaint();
  }, [ready, grid, rainOpacity]);

  useEffect(() => {
    if (!ready) return;
    (mapRef.current?.getSource("strikes") as GeoJSONSource | undefined)?.setData(strikeData(strikes));
  }, [ready, strikes]);

  useEffect(() => {
    if (!ready) return;
    (mapRef.current?.getSource("spot") as GeoJSONSource | undefined)?.setData(spotData(spot));
    mapRef.current?.easeTo({ center: [spot.lon, spot.lat], duration: 500 });
  }, [ready, spot]);

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-sm text-white/70">
        The map couldn&apos;t load on this device. Lightning distances and official forecasts below still work.
      </div>
    );
  }

  // MapLibre sets position on its container, so size it with a wrapper.
  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div ref={holder} style={{ width: "100%", height: "100%" }} />
    </div>
  );
}
