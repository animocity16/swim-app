// Checks that official API replies still look the way we expect. If NEA/data.gov.sg
// changes a format, we want a loud "unavailable", never a quiet, calm-looking screen.
// Pure functions so they can be tested against saved replies.

import type { AreaForecast, PeriodForecast, RadarBounds, Strike } from "./types";

type Obj = Record<string, unknown>;

function obj(v: unknown, what: string): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`Unexpected format: ${what}`);
  return v as Obj;
}
function arr(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`Unexpected format: ${what}`);
  return v;
}
function text(v: unknown, what: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`Unexpected format: ${what}`);
  return v;
}
function time(v: unknown, what: string): string {
  const s = text(v, what);
  if (Number.isNaN(Date.parse(s))) throw new Error(`Unexpected time: ${what}`);
  return s;
}
function num(v: unknown, what: string): number {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`Unexpected number: ${what}`);
  return n;
}

export type RadarPage = {
  frames: { time: string; url: string }[];
  bounds: RadarBounds | null;
};

export function parseRadar(data: unknown): RadarPage {
  const d = obj(data, "radar");
  const frames: RadarPage["frames"] = [];
  for (const r of arr(d.records, "radar records")) {
    const rec = obj(r, "radar record");
    const image = obj(rec.image, "radar image");
    const url = text(image.url, "radar image url");
    if (!url.startsWith("https://")) throw new Error("Unexpected radar image address");
    frames.push({ time: time(rec.timestamp, "radar timestamp"), url });
  }
  let bounds: RadarBounds | null = null;
  if (d.boundaryBox) {
    const box = obj(d.boundaryBox, "radar box");
    const ul = obj(box.upperLeft, "radar corner");
    const lr = obj(box.lowerRight, "radar corner");
    bounds = {
      north: num(ul.latitude, "north"),
      west: num(ul.longitude, "west"),
      south: num(lr.latitude, "south"),
      east: num(lr.longitude, "east"),
    };
    // Must surround Singapore, or the rain would be drawn in the wrong place.
    if (!(bounds.north > 1.5 && bounds.south < 1.15 && bounds.west < 103.6 && bounds.east > 104.1)) {
      throw new Error("Radar picture no longer covers Singapore as expected");
    }
  }
  return { frames, bounds };
}

export type LightningPage = {
  recordTimes: number[];
  strikes: Strike[];
  unreadable: number; // strikes we received but could not understand
  token: string;
};

export function parseLightning(data: unknown): LightningPage {
  const d = obj(data, "lightning");
  const recordTimes: number[] = [];
  const strikes: Strike[] = [];
  let unreadable = 0;
  for (const r of arr(d.records, "lightning records")) {
    const rec = obj(r, "lightning record");
    recordTimes.push(Date.parse(time(rec.datetime, "lightning record time")));
    // A missing list is a format change, not "no lightning".
    for (const s of arr(obj(rec.item, "lightning item").readings, "lightning readings")) {
      try {
        const one = obj(s, "strike");
        const loc = obj(one.location, "strike location");
        strikes.push({
          lat: num(loc.latitude, "strike latitude"),
          // The official feed has spelled this both ways.
          lon: num(loc.longitude ?? loc.longtitude, "strike longitude"),
          time: time(one.datetime, "strike time"),
          type: one.type === "G" ? "G" : "C",
        });
      } catch {
        unreadable++;
      }
    }
  }
  return { recordTimes, strikes, unreadable, token: typeof d.paginationToken === "string" ? d.paginationToken : "" };
}

export function parseTwoHour(data: unknown) {
  const d = obj(data, "2-hour forecast");
  const item = obj(arr(d.items, "2-hour items")[0], "2-hour item");
  const where = new Map<string, Obj>();
  for (const a of arr(d.area_metadata, "areas")) {
    const area = obj(a, "area");
    where.set(text(area.name, "area name"), obj(area.label_location, "area location"));
  }
  const areas: AreaForecast[] = [];
  for (const f of arr(item.forecasts, "area forecasts")) {
    const one = obj(f, "area forecast");
    const name = text(one.area, "area name");
    const loc = where.get(name);
    if (!loc) continue;
    const value = typeof one.forecast === "string" ? one.forecast : obj(one.forecast, "forecast").text;
    areas.push({ name, lat: num(loc.latitude, "lat"), lon: num(loc.longitude, "lon"), forecast: text(value, "forecast") });
  }
  if (areas.length < 20) throw new Error("Unexpected format: too few forecast areas");
  const valid = obj(item.valid_period, "valid period");
  return {
    issuedAt: time(item.update_timestamp, "2-hour issue time"),
    validText: text(valid.text, "valid text"),
    validEnd: time(valid.end, "valid end"),
    areas,
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "6 pm 30 Nov" in Singapore time. Built from the timestamp because NEA's own wording has been wrong. */
function sgLabel(iso: string): string {
  const d = new Date(Date.parse(iso) + 8 * 3600_000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const hour = `${h % 12 || 12}${m ? `.${String(m).padStart(2, "0")}` : ""}`;
  const when = h === 12 && !m ? "Midday" : h === 0 && !m ? "Midnight" : `${hour} ${h < 12 ? "am" : "pm"}`;
  return `${when} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export function parseDay(data: unknown) {
  const d = obj(data, "24-hour forecast");
  const rec = obj(arr(d.records, "24-hour records")[0], "24-hour record");
  const general = obj(rec.general, "general forecast");
  const temp = (general.temperature ?? {}) as Obj;
  const periods: PeriodForecast[] = arr(rec.periods, "periods").map((p) => {
    const one = obj(p, "period");
    const when = obj(one.timePeriod, "time period");
    const regions: Record<string, string> = {};
    const raw = obj(one.regions, "regions");
    for (const key of ["north", "south", "east", "west", "central"]) {
      const v = raw[key];
      regions[key] = text(typeof v === "string" ? v : obj(v, `region ${key}`).text, `region ${key}`);
    }
    const start = time(when.start, "start");
    const end = time(when.end, "end");
    return { label: `${sgLabel(start)} to ${sgLabel(end)}`, start, end, regions };
  });
  if (!periods.length) throw new Error("Unexpected format: no forecast periods");
  return {
    issuedAt: time(rec.updatedTimestamp ?? rec.timestamp, "24-hour issue time"),
    validText: `${sgLabel(time(obj(general.validPeriod, "validity").start, "validity start"))} to ${sgLabel(
      time(obj(general.validPeriod, "validity").end, "validity end")
    )}`,
    summary: text(obj(general.forecast, "summary").text, "summary text"),
    tempLow: typeof temp.low === "number" ? temp.low : null,
    tempHigh: typeof temp.high === "number" ? temp.high : null,
    periods,
  };
}
