// Server only. One shared fetch-and-cache layer for the official data.gov.sg weather APIs,
// so a hundred parents refreshing at once do not mean a hundred upstream calls.
//
// Optional env var DATA_GOV_SG_API_KEY (free) raises the rate limit.

import { parseDay, parseLightning, parseRadar, parseTwoHour, type RadarPage } from "./schema";
import type { ForecastResponse, LightningResponse, RadarBounds, Strike } from "./types";

const BASE = "https://api-open.data.gov.sg/v2/real-time/api";
export const RADAR_RANGE = "240km"; // wide picture: needed to see rain before it arrives

type Entry = { value: unknown; at: number; pending?: Promise<unknown> };
const store = new Map<string, Entry>();

/** In-memory cache. If a refresh fails, returns the last good value and flags it. */
async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<{ value: T; failed: boolean }> {
  const entry = store.get(key) ?? { value: undefined, at: 0 };
  store.set(key, entry);
  if (entry.value !== undefined && Date.now() - entry.at < ttlMs) return { value: entry.value as T, failed: false };
  try {
    entry.pending ??= load().then((v) => {
      entry.value = v;
      entry.at = Date.now();
      return v;
    });
    const value = (await entry.pending) as T;
    return { value, failed: false };
  } catch (err) {
    if (entry.value !== undefined) return { value: entry.value as T, failed: true };
    throw err;
  } finally {
    entry.pending = undefined;
  }
}

async function getJson(path: string): Promise<unknown> {
  const key = process.env.DATA_GOV_SG_API_KEY;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}/${path}`, {
      cache: "no-store",
      headers: key ? { "x-api-key": key } : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 429 && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`data.gov.sg ${res.status} for ${path}`);
    const json = (await res.json()) as { code?: number; data?: unknown; errorMsg?: string };
    if (json.code !== 0 || !json.data) throw new Error(`data.gov.sg error for ${path}: ${json.errorMsg}`);
    return json.data;
  }
}

// Singapore is UTC+8 all year.
function sgDate(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

// "2026-11-28T15:25:00+08:00" -> "202611281525"
function stamp(iso: string): string {
  return iso.slice(0, 16).replace(/[-T:]/g, "");
}

type RadarList = {
  frames: { ts: string; time: string; url: string }[];
  bounds: RadarBounds;
  fetchedAt: string;
};

export async function radarList(): Promise<{ value: RadarList; failed: boolean }> {
  return cached("radar", 60_000, async () => {
    const now = Date.now();
    // Only in the first two hours of a day may "today" be missing and yesterday stand in.
    const justAfterMidnight = (now + 8 * 3600_000) % 86400_000 < 2 * 3600_000;
    const read = async (date: string): Promise<RadarPage> =>
      parseRadar(await getJson(`weather-radar-images/${RADAR_RANGE}?date=${date}`));

    const today = await read(sgDate(now)).catch((err) => {
      if (!justAfterMidnight) throw err; // keep the last good list and flag it
      return null;
    });
    let records = today?.frames ?? [];
    let bounds = today?.bounds ?? null;
    // Just after midnight today's list is short, so top up with yesterday's.
    if (justAfterMidnight && records.length < 20) {
      const prev = await read(sgDate(now - 86400_000));
      records = records.concat(prev.frames);
      bounds ??= prev.bounds;
    }
    const byStamp = new Map(records.map((r) => [stamp(r.time), r]));
    const frames = [...byStamp.entries()]
      .map(([ts, r]) => ({ ts, time: r.time, url: r.url }))
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .slice(-25);
    if (!frames.length || !bounds) throw new Error("No radar frames returned");
    return { frames, bounds, fetchedAt: new Date().toISOString() };
  });
}

export async function lightning(): Promise<LightningResponse> {
  const { value, failed } = await cached("lightning", 60_000, async () => {
    const now = Date.now();
    const cutoff = now - 65 * 60_000;
    const times = new Set<number>();
    const all: Strike[] = [];
    let unreadable = 0;
    let oldest = Infinity;

    // Newest first, 25 two-minute records per page.
    const readDay = async (date: string) => {
      let token = "";
      for (let page = 0; page < 3 && oldest > cutoff; page++) {
        const data = parseLightning(
          await getJson(`weather?api=lightning&date=${date}${token ? `&paginationToken=${encodeURIComponent(token)}` : ""}`)
        );
        for (const t of data.recordTimes) {
          times.add(t);
          oldest = Math.min(oldest, t);
        }
        all.push(...data.strikes);
        unreadable += data.unreadable;
        token = data.token;
        if (!token) break;
      }
    };
    await readDay(sgDate(now));
    if (oldest > cutoff && sgDate(cutoff) !== sgDate(now)) await readDay(sgDate(cutoff));
    if (!times.size) throw new Error("No lightning records returned");

    const seen = new Set<string>();
    const strikes = all.filter((s) => {
      if (Date.parse(s.time) < cutoff) return false;
      const id = `${s.time}|${s.lat}|${s.lon}|${s.type}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    strikes.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));

    // The feed reports every 2 minutes. A hole in the past hour means we may have missed strikes.
    const hour = [...times].filter((t) => t >= now - 62 * 60_000).sort((a, b) => a - b);
    const holes = hour.some((t, i) => i > 0 && t - hour[i - 1] > 4 * 60_000);
    return {
      strikes,
      latestRecord: new Date(Math.max(...times)).toISOString(),
      coversFrom: new Date(oldest).toISOString(),
      complete: oldest <= now - 58 * 60_000 && !holes && unreadable === 0,
      fetchedAt: new Date().toISOString(),
    };
  });
  return { ...value, upstreamError: failed };
}

export async function forecast(): Promise<ForecastResponse> {
  const two = cached("2h", 5 * 60_000, async () => parseTwoHour(await getJson("two-hr-forecast")));
  const day = cached("24h", 10 * 60_000, async () => parseDay(await getJson("twenty-four-hr-forecast")));

  const [a, b] = await Promise.allSettled([two, day]);
  for (const r of [a, b]) if (r.status === "rejected") console.error("[weather forecast]", r.reason);
  return {
    twoHour: a.status === "fulfilled" ? a.value.value : null,
    day: b.status === "fulfilled" ? b.value.value : null,
    fetchedAt: new Date().toISOString(),
    upstreamError: [a, b].some((r) => r.status === "rejected" || r.value.failed),
  };
}

/** JSON reply cached at Vercel's edge, so most visitors never reach the function at all. */
export function weatherJson(body: unknown, seconds: number): Response {
  return Response.json(body, {
    headers: { "Cache-Control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=30` },
  });
}

export function weatherUnavailable(err: unknown): Response {
  console.error("[weather]", err);
  return Response.json({ error: "Weather source unavailable" }, { status: 502, headers: { "Cache-Control": "no-store" } });
}
