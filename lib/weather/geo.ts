import type { RadarBounds } from "./types";

export function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export function toPixel(bounds: RadarBounds, size: number, lat: number, lon: number) {
  return {
    x: ((lon - bounds.west) / (bounds.east - bounds.west)) * size,
    y: ((bounds.north - lat) / (bounds.north - bounds.south)) * size,
    kmPerPixel: distanceKm(lat, bounds.west, lat, bounds.east) / size,
  };
}

export function circleRing(lat: number, lon: number, km: number): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i <= 72; i++) {
    const a = (i / 72) * 2 * Math.PI;
    out.push([
      lon + (km / (111.32 * Math.cos((lat * Math.PI) / 180))) * Math.cos(a),
      lat + (km / 110.57) * Math.sin(a),
    ]);
  }
  return out;
}

export function regionFor(lat: number, lon: number): "north" | "south" | "east" | "west" | "central" {
  if (lat > 1.39) return "north";
  if (lon > 103.9) return "east";
  if (lon < 103.77) return "west";
  if (lat < 1.3) return "south";
  return "central";
}
