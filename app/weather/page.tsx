"use client";

// Weather & Lightning. Public page: no login, no database reads or writes.
// Three kinds of information, always labelled:
//   OBSERVED  - radar and lightning from NEA/MSS
//   OFFICIAL  - NEA/MSS forecasts
//   NATRIX    - our experimental movement-based rain prediction

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import WeatherMap from "./WeatherMap";
import type { NowcastReply, NowcastRequest } from "./nowcast.worker";
import { gridFromRgba, sampleAround, LEVEL_HEAVY, LEVEL_MODERATE, type Grid } from "@/lib/weather/nowcast";
import {
  ARRIVAL_RADIUS_KM,
  BACKTEST,
  checkSummary,
  confidenceFor,
  OUTLOOK_LEADS,
  outlookText,
  SEARCH_RADIUS_KM,
} from "@/lib/weather/confidence";
import type { SelfCheck } from "@/lib/weather/nowcast";
import { distanceKm, regionFor, toPixel } from "@/lib/weather/geo";
import { inSingapore } from "@/lib/weather/singapore";
import { POOLS } from "@/lib/weather/pools";
import type { ForecastResponse, LightningResponse, RadarResponse } from "@/lib/weather/types";

const SIZE = 480;
const LEADS = Array.from({ length: 24 }, (_, i) => (i + 1) * 10); // 10 min ... 4 h
const RADAR_STALE_MIN = 20;
const LIGHTNING_STALE_MIN = 10;
const POOL_KEY = "natrix_weather_pool";

type Layer = "rain" | "lightning" | "both";
type Frame = { kind: "observed" | "predicted"; time: number; lead: number; grid: Grid };
type Spot = { id: string; name: string; lat: number; lon: number };

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-SG", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Singapore" });

const minutesAgo = (ms: number, now: number) => Math.max(0, Math.round((now - ms) / 60_000));

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return (await res.json()) as T;
}

/** Keeps data fresh while the page is visible. Old data is kept if a refresh fails. */
function useFeed<T>(url: string, everyMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await getJson<T>(url));
      setError(false);
    } catch {
      setError(true);
    }
  }, [url]);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, everyMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, everyMs]);

  return { data, error, reload: load };
}

async function loadGrid(ts: string): Promise<Grid> {
  const res = await fetch(`/api/weather/radar/frame?ts=${ts}`);
  if (!res.ok) throw new Error(`frame ${ts}`);
  // Ask the browser not to adjust colours: rain is read from the exact colour values.
  const bitmap = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  if (bitmap.width !== SIZE || bitmap.height !== SIZE) throw new Error(`frame size ${ts}`);
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no canvas");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return gridFromRgba(ctx.getImageData(0, 0, SIZE, SIZE).data, SIZE, SIZE);
}

type Observed = { ts: string; time: number; grid: Grid };

/** Downloads the past hour of radar pictures, reusing the ones already held. */
function useRadarFrames(radar: RadarResponse | null) {
  const cache = useRef(new Map<string, Grid>());
  const [frames, setFrames] = useState<Observed[]>([]);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!radar) return;
    let cancelled = false;
    const latest = Date.parse(radar.frames[radar.frames.length - 1].time);
    const wanted = radar.frames.filter((f) => latest - Date.parse(f.time) <= 60 * 60_000);

    (async () => {
      const loaded = await Promise.all(
        wanted.map(async (f) => {
          try {
            let grid = cache.current.get(f.ts);
            if (!grid) {
              grid = await loadGrid(f.ts);
              cache.current.set(f.ts, grid);
            }
            return { ts: f.ts, time: Date.parse(f.time), grid };
          } catch {
            return null;
          }
        })
      );
      if (cancelled) return;
      const ok = loaded.filter((f): f is Observed => f !== null);
      setError(ok.length < wanted.length);
      if (ok.length) setFrames(ok);
      const keep = new Set(wanted.map((f) => f.ts));
      for (const key of cache.current.keys()) if (!keep.has(key)) cache.current.delete(key);
    })();

    return () => {
      cancelled = true;
    };
  }, [radar]);

  return { frames, error };
}

type Prediction = {
  status: "working" | "ready" | "none";
  base: number;
  grids: Grid[];
  check: SelfCheck | null;
  reason?: string;
};

const noPrediction = (base: number, reason: string): Prediction => ({ status: "none", base, grids: [], check: null, reason });

function useNowcast(frames: Observed[], now: number): Prediction {
  const [result, setResult] = useState<Prediction>({ status: "working", base: 0, grids: [], check: null });
  const latest = frames.length ? frames[frames.length - 1] : null;
  const stale = latest ? now - latest.time > RADAR_STALE_MIN * 60_000 : false;
  const framesRef = useRef(frames);
  // Declared before the prediction effect, so the ref is up to date when that one runs.
  useEffect(() => {
    framesRef.current = frames;
  }, [frames]);

  useEffect(() => {
    const all = framesRef.current;
    if (!all.length) return;
    const base = all[all.length - 1].time;
    if (stale) {
      setResult(noPrediction(base, "Radar is out of date, so no prediction is made."));
      return;
    }
    // The maths needs pictures exactly 5 minutes apart. NEA sometimes skips one, so a
    // single missing picture is filled with the average of its two neighbours.
    const STEP = 5 * 60_000;
    const byTime = new Map(all.map((f) => [f.time, f.grid]));
    const run: Grid[] = [];
    for (let k = 0; k <= 12; k++) {
      const t = base - k * STEP;
      let grid = byTime.get(t);
      if (!grid) {
        const before = byTime.get(t - STEP);
        const after = byTime.get(t + STEP);
        if (!before || !after) break;
        const data = new Int8Array(after.data.length);
        for (let i = 0; i < data.length; i++) {
          const a = before.data[i];
          const b = after.data[i];
          data[i] = a < 0 || b < 0 ? -1 : Math.ceil((a + b) / 2);
        }
        grid = { w: after.w, h: after.h, data };
      }
      run.unshift(grid);
    }
    if (run.length < 4) {
      setResult(noPrediction(base, "Recent radar pictures have gaps, so no prediction is made."));
      return;
    }
    let worker: Worker;
    try {
      worker = new Worker(new URL("./nowcast.worker.ts", import.meta.url));
    } catch {
      setResult(noPrediction(base, "This device can't run the prediction."));
      return;
    }
    setResult((r) => ({ ...r, status: "working" }));
    // Never leave "working" on screen for ever (phones can silently kill a worker).
    const giveUp = setTimeout(() => {
      worker.terminate();
      setResult(noPrediction(base, "The prediction took too long on this device."));
    }, 30_000);
    worker.onmessage = (e: MessageEvent<NowcastReply>) => {
      clearTimeout(giveUp);
      setResult(
        e.data.grids
          ? { status: "ready", base, grids: e.data.grids, check: e.data.check }
          : noPrediction(base, "Not enough rain on radar to measure movement. New storms can still form at any time.")
      );
      worker.terminate();
    };
    worker.onerror = () => {
      clearTimeout(giveUp);
      setResult(noPrediction(base, "The prediction failed on this device."));
      worker.terminate();
    };
    const message: NowcastRequest = { grids: run, leads: LEADS };
    worker.postMessage(message);
    return () => {
      clearTimeout(giveUp);
      worker.terminate();
    };
  }, [latest?.ts, stale]);

  // Never show a prediction made from radar that has since gone out of date.
  return stale && latest ? noPrediction(latest.time, "Radar is out of date, so no prediction is made.") : result;
}

function Tag({ kind }: { kind: "observed" | "official" | "natrix" }) {
  const style = {
    observed: { label: "OBSERVED · NEA/MSS", bg: "rgba(56,189,248,0.22)", fg: "#BAE6FD" },
    official: { label: "OFFICIAL FORECAST · NEA/MSS", bg: "rgba(134,239,172,0.2)", fg: "#BBF7D0" },
    natrix: { label: "NATRIX PREDICTION · EXPERIMENTAL", bg: "rgba(253,186,116,0.22)", fg: "#FED7AA" },
  }[kind];
  return (
    <span className="inline-block rounded-full px-2 py-0.5 text-[10px] font-bold tracking-wide" style={{ background: style.bg, color: style.fg }}>
      {style.label}
    </span>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="mb-3 rounded-2xl px-4 py-3 text-sm font-semibold"
      style={{ background: "rgba(220,38,38,0.28)", border: "1px solid rgba(252,165,165,0.5)", color: "#FEE2E2" }}
    >
      ⚠️ {children}
    </div>
  );
}

export default function WeatherPage() {
  const radar = useFeed<RadarResponse>("/api/weather/radar", 60_000);
  const lightning = useFeed<LightningResponse>("/api/weather/lightning", 60_000);
  const forecast = useFeed<ForecastResponse>("/api/weather/forecast", 5 * 60_000);

  const [now, setNow] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, []);
  // Also refresh the clock as soon as new data arrives.
  useEffect(() => {
    const t = setTimeout(() => setNow(Date.now()), 0);
    return () => clearTimeout(t);
  }, [radar.data, lightning.data]);

  const { frames: observed, error: frameError } = useRadarFrames(radar.data);
  const prediction = useNowcast(observed, now);

  // ── Location ────────────────────────────────────────────────────────────────
  const [poolId, setPoolId] = useState("ocbc");
  const [here, setHere] = useState<{ lat: number; lon: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationNote, setLocationNote] = useState("");

  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const saved = localStorage.getItem(POOL_KEY);
        if (saved && POOLS.some((p) => p.id === saved)) setPoolId(saved);
      } catch {}
    }, 0);
    return () => clearTimeout(t);
  }, []);

  const pickPool = useCallback((id: string) => {
    setPoolId(id);
    setLocationNote("");
    if (id !== "here") {
      try {
        localStorage.setItem(POOL_KEY, id);
      } catch {}
    }
  }, []);

  function useMyLocation() {
    if (!navigator.geolocation) {
      setLocationNote("This browser can't share location.");
      return;
    }
    setLocating(true);
    setLocationNote("");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        const { latitude, longitude, accuracy } = pos.coords;
        if (!inSingapore(latitude, longitude)) {
          // Singapore forecasts and distances would be meaningless where they are.
          setHere(null);
          setPoolId((current) => (current === "here" ? POOLS[0].id : current));
          setLocationNote(
            "You appear to be outside Singapore. Natrix only covers Singapore, so what you see is for the selected pool, not for where you are."
          );
          return;
        }
        setHere({ lat: latitude, lon: longitude });
        setPoolId("here");
        if (accuracy > 1500) {
          setLocationNote(`Your phone's location is rough (within about ${Math.round(accuracy / 1000)} km). Distances may be off.`);
        }
      },
      () => {
        setLocationNote("Couldn't get your location. Check location permission, or pick a pool.");
        setLocating(false);
      },
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 }
    );
  }

  const spot: Spot = useMemo(() => {
    if (poolId === "here" && here) return { id: "here", name: "My location", ...here };
    return POOLS.find((p) => p.id === poolId) ?? POOLS[0];
  }, [poolId, here]);

  // ── Timeline ────────────────────────────────────────────────────────────────
  const timeline: Frame[] = useMemo(() => {
    const past: Frame[] = observed.map((f) => ({ kind: "observed", time: f.time, lead: 0, grid: f.grid }));
    const latest = observed[observed.length - 1];
    if (!latest || prediction.status !== "ready" || prediction.base !== latest.time) return past;
    return past.concat(
      prediction.grids.map((grid, i) => ({
        kind: "predicted" as const,
        time: prediction.base + LEADS[i] * 60_000,
        lead: LEADS[i],
        grid,
      }))
    );
  }, [observed, prediction]);

  const nowIndex = Math.max(0, observed.length - 1);
  const [picked, setPicked] = useState<number | null>(null); // null = follow latest radar
  const [playing, setPlaying] = useState(false);
  const [layer, setLayer] = useState<Layer>("both");
  const index = Math.min(picked ?? nowIndex, Math.max(0, timeline.length - 1));
  const frame = timeline[index] ?? null;

  useEffect(() => {
    if (!playing || timeline.length < 2) return;
    const t = setInterval(() => {
      setPicked((p) => ((p ?? nowIndex) + 1) % timeline.length);
    }, 450);
    const stopWhenHidden = () => document.visibilityState === "hidden" && setPlaying(false);
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", stopWhenHidden);
    };
  }, [playing, timeline.length, nowIndex]);

  const showRain = layer !== "lightning";
  const showLightning = layer !== "rain" && frame?.kind !== "predicted";

  const mapStrikes = useMemo(() => {
    if (!showLightning || !lightning.data) return [];
    const atLatest = index === nowIndex || !frame;
    const end = atLatest ? now : frame.time;
    const from = (atLatest && frame ? frame.time : end) - 10 * 60_000;
    return lightning.data.strikes
      .filter((s) => {
        const t = Date.parse(s.time);
        return t > from && t <= end;
      })
      .map((s) => ({ ...s, fresh: end - Date.parse(s.time) <= 5 * 60_000 }));
  }, [showLightning, lightning.data, index, nowIndex, frame, now]);

  // ── Lightning near the chosen spot (observations only) ──────────────────────
  const lightningTime = lightning.data?.latestRecord ? Date.parse(lightning.data.latestRecord) : null;
  const lightningStale = lightningTime !== null && now - lightningTime > LIGHTNING_STALE_MIN * 60_000;
  const lightningTrusted =
    !!lightning.data && !lightning.error && !lightning.data.upstreamError && !lightningStale && lightning.data.complete;

  const near = useMemo(() => {
    const list = (lightning.data?.strikes ?? [])
      .filter((s) => now - Date.parse(s.time) <= 60 * 60_000)
      .map((s) => ({ ...s, km: distanceKm(spot.lat, spot.lon, s.lat, s.lon), at: Date.parse(s.time) }));
    const recent = list.filter((s) => now - s.at <= 30 * 60_000);
    const nearest = [...list].sort((a, b) => a.km - b.km)[0] ?? null;
    return {
      counts: [5, 10, 20].map((km) => ({ km, n: recent.filter((s) => s.km <= km).length })),
      nearest,
      latest: list.filter((s) => s.km <= 20).sort((a, b) => b.at - a.at).slice(0, 5),
    };
  }, [lightning.data, spot, now]);

  // ── Rain at the chosen spot ─────────────────────────────────────────────────
  const radarTime = observed.length ? observed[observed.length - 1].time : null;
  const radarStale = radarTime !== null && now - radarTime > RADAR_STALE_MIN * 60_000;

  const pixel = radar.data ? toPixel(radar.data.bounds, SIZE, spot.lat, spot.lon) : null;
  const inRadar = !!pixel && pixel.x >= 0 && pixel.y >= 0 && pixel.x < SIZE && pixel.y < SIZE;

  const rainNow = useMemo(() => {
    const latest = observed[observed.length - 1];
    if (!latest || !pixel || !inRadar) return null;
    const s = sampleAround(latest.grid, pixel.x, pixel.y, ARRIVAL_RADIUS_KM / pixel.kmPerPixel);
    if (s.unknownShare > 0.1) return "Radar can't be read properly here";
    if (s.rainShare === 0) return "No rain showing on radar within 3 km";
    const strength = s.maxLevel >= LEVEL_HEAVY ? "Heavy" : s.maxLevel >= LEVEL_MODERATE ? "Moderate" : "Light";
    return `${strength} rain showing within 3 km`;
  }, [observed, pixel, inRadar]);

  const outlook = useMemo(() => {
    if (prediction.status !== "ready" || !pixel || !inRadar) return null;
    return OUTLOOK_LEADS.map((lead) => {
      const radius = SEARCH_RADIUS_KM[lead] / pixel.kmPerPixel;
      const s = sampleAround(prediction.grids[LEADS.indexOf(lead)], pixel.x, pixel.y, radius);
      const text = s.unknownShare > 0.3 ? { shown: "Can't tell", followed: "" } : outlookText(lead, s.rainShare);
      const { text: confidence } = confidenceFor(lead, prediction.check);
      return { lead, ...text, confidence, time: prediction.base + lead * 60_000 };
    });
  }, [prediction, pixel, inRadar]);

  // ── Official forecasts ──────────────────────────────────────────────────────
  const area = useMemo(() => {
    const areas = forecast.data?.twoHour?.areas ?? [];
    return (
      [...areas].sort(
        (a, b) => distanceKm(spot.lat, spot.lon, a.lat, a.lon) - distanceKm(spot.lat, spot.lon, b.lat, b.lon)
      )[0] ?? null
    );
  }, [forecast.data, spot]);
  const region = regionFor(spot.lat, spot.lon);
  const twoHourExpired = !!forecast.data?.twoHour && now > Date.parse(forecast.data.twoHour.validEnd);
  const periods = (forecast.data?.day?.periods ?? []).filter((p) => Date.parse(p.end) > now);

  // Thunderstorm risk: only ever raised by evidence, never "all clear".
  const risk = useMemo(() => {
    const thundery = (t?: string) => /thunder/i.test(t ?? "");
    const reasons: string[] = [];
    const struck = (lightning.data?.strikes ?? []).some(
      (s) => now - Date.parse(s.time) <= 30 * 60_000 && distanceKm(spot.lat, spot.lon, s.lat, s.lon) <= 10
    );
    if (struck) reasons.push("Lightning detected within 10 km in the last 30 minutes.");
    const twoSays = !twoHourExpired && thundery(area?.forecast);
    if (twoSays) reasons.push(`Official 2-hour forecast for ${area?.name}: ${area?.forecast}.`);
    const later = periods.find((p) => thundery(p.regions[region]));
    if (later) reasons.push(`Official 24-hour forecast mentions thunder in the ${region} (${later.label}).`);

    if (!struck && !lightningTrusted) reasons.push("Lightning data can't be relied on right now.");

    if (struck) return { title: "Danger: lightning nearby", colour: "#FCA5A5", reasons };
    if (twoSays) return { title: "High: thunderstorms forecast soon", colour: "#FDBA74", reasons };
    if (later) return { title: "Watch: thunderstorms forecast later", colour: "#FDE68A", reasons };
    if (!forecast.data?.twoHour || twoHourExpired || !periods.length || forecast.error || !lightningTrusted) {
      return {
        title: "Unknown: data missing or out of date",
        colour: "#E5E7EB",
        reasons: [...reasons, "Don't rely on this screen right now."],
      };
    }
    return {
      title: "No thunderstorm signal in current data",
      colour: "#E5E7EB",
      reasons: [...reasons, "This is not an all-clear. Storms can form quickly."],
    };
  }, [lightning.data, now, spot, area, twoHourExpired, periods, region, forecast.data, forecast.error, lightningTrusted]);

  const confidence = frame?.kind === "predicted" ? confidenceFor(frame.lead, prediction.check) : null;
  const missingFrames = observed.length > 0 && observed.length < 13;
  const pastShare = timeline.length > 1 ? (nowIndex / (timeline.length - 1)) * 100 : 100;

  return (
    <div className="shell">
      <div className="container-app md:max-w-2xl">
        <header className="mb-3 flex items-end justify-between gap-3">
          <div>
            <p className="label accent-text">Natrix</p>
            <h1 className="text-2xl font-bold tracking-tight">Weather &amp; Lightning</h1>
          </div>
          <Link href="/" className="text-xs font-semibold text-white/60 underline underline-offset-2">
            Back to Natrix
          </Link>
        </header>

        <Warning>
          Not a safety system. Natrix never gives an all-clear to swim. Follow your coach, lifeguards and the pool&apos;s own
          lightning alarm.
        </Warning>

        {(radar.error || radar.data?.upstreamError || frameError) && (
          <Warning>Couldn&apos;t refresh all radar data. What you see may be old or incomplete.</Warning>
        )}
        {radarStale && radarTime && <Warning>Radar is {minutesAgo(radarTime, now)} minutes old.</Warning>}
        {missingFrames && <Warning>Some radar pictures from the past hour are missing.</Warning>}
        {(forecast.error || forecast.data?.upstreamError) && (
          <Warning>Official forecasts couldn&apos;t all be refreshed. They may be old or missing.</Warning>
        )}
        {(lightning.error || lightning.data?.upstreamError) && (
          <Warning>Lightning feed can&apos;t be refreshed. Missing dots do not mean there is no lightning.</Warning>
        )}
        {lightningStale && lightningTime && (
          <Warning>Lightning data is {minutesAgo(lightningTime, now)} minutes old.</Warning>
        )}
        {lightning.data && !lightning.data.complete && (
          <Warning>Lightning data for the past hour is incomplete. Strikes may be missing.</Warning>
        )}

        <div className="mb-3 flex gap-2">
          <select
            aria-label="Choose a pool or location"
            className="input !h-12 min-w-0 flex-1"
            value={poolId}
            onChange={(e) => pickPool(e.target.value)}
          >
            {here && <option value="here">My location</option>}
            {POOLS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button type="button" className="btn-outline whitespace-nowrap" onClick={useMyLocation} disabled={locating}>
            {locating ? "Finding…" : "📍 Me"}
          </button>
        </div>
        {locationNote && <p className="mb-3 text-xs text-amber-200">{locationNote}</p>}

        <div className="segmented mb-3 grid grid-cols-3 gap-1 !p-1">
          {(
            [
              ["rain", "🌧️ Rain"],
              ["lightning", "⚡ Lightning"],
              ["both", "Both"],
            ] as [Layer, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={layer === id}
              onClick={() => setLayer(id)}
              className={`${layer === id ? "segmented-btn-active" : "segmented-btn"} whitespace-nowrap !px-1 !py-2 !text-xs`}
            >
              {label}
            </button>
          ))}
        </div>

        <div
          className="relative overflow-hidden rounded-3xl"
          style={{ height: "min(56vh, 460px)", minHeight: 320, border: "1px solid rgba(255,255,255,0.22)", background: "#0b1220" }}
        >
          {radar.data ? (
            <WeatherMap
              bounds={radar.data.bounds}
              grid={showRain && frame ? frame.grid : null}
              rainOpacity={confidence?.opacity ?? 0.9}
              strikes={mapStrikes}
              spot={spot}
              onPickPool={pickPool}
            />
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-center text-sm text-white/60">
              {radar.error ? "Radar is unavailable right now. Retrying every minute." : "Loading radar…"}
            </div>
          )}
          {frame && (
            <div className="pointer-events-none absolute left-2 top-2 max-w-[80%] rounded-2xl px-3 py-2" style={{ background: "rgba(3,7,18,0.82)" }}>
              <p className="text-lg font-bold leading-tight">{clock(frame.time)}</p>
              {confidence ? (
                <>
                  <p className="text-[11px] font-bold" style={{ color: "#FED7AA" }}>
                    {confidence.experimental ? "EXPERIMENTAL" : "PREDICTED"} +{frame.lead} min
                  </p>
                  <p className="text-[11px]" style={{ color: confidence.colour }}>
                    {confidence.text}
                  </p>
                  <p className="text-[11px] text-white/70">{confidence.detail}</p>
                  {layer !== "rain" && <p className="text-[11px] text-white/60">Lightning is never predicted</p>}
                </>
              ) : (
                <p className="text-[11px] font-bold" style={{ color: "#BAE6FD" }}>
                  {radarStale ? "OLD RADAR — NOT CURRENT" : "OBSERVED RADAR"}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="card-soft mt-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="btn !h-11 !w-11 flex-shrink-0 !p-0 text-lg"
              onClick={() => setPlaying((p) => !p)}
              aria-label={playing ? "Pause animation" : "Play animation"}
              disabled={timeline.length < 2}
            >
              {playing ? "❚❚" : "▶"}
            </button>
            <div className="min-w-0 flex-1">
              <input
                type="range"
                aria-label="Radar timeline"
                className="w-full"
                style={{ accentColor: "#F59E0B" }}
                min={0}
                max={Math.max(0, timeline.length - 1)}
                value={index}
                onChange={(e) => {
                  setPlaying(false);
                  setPicked(Number(e.target.value));
                }}
              />
              <div className="flex h-1.5 overflow-hidden rounded-full">
                <div style={{ width: `${pastShare}%`, background: "#38BDF8" }} />
                <div style={{ flex: 1, background: "repeating-linear-gradient(90deg,#FDBA74 0 4px,transparent 4px 7px)" }} />
              </div>
              <div className="mt-1 flex justify-between text-[10px] text-white/55">
                <span>{timeline[0] ? clock(timeline[0].time) : ""} · past hour</span>
                <span>
                  {timeline.length > observed.length ? `predicted to ${clock(timeline[timeline.length - 1].time)}` : ""}
                </span>
              </div>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="btn-outline !px-3 !py-1.5 text-xs"
              onClick={() => {
                setPlaying(false);
                setPicked(null);
              }}
            >
              Jump to latest radar
            </button>
            <p className="text-[11px] text-white/60">
              Radar {radarTime ? clock(radarTime) : "—"} · Lightning {lightningTime ? clock(lightningTime) : "—"}
            </p>
          </div>
          {prediction.status === "working" && observed.length > 0 && (
            <p className="mt-2 text-xs text-white/60">Working out rain movement…</p>
          )}
          {prediction.status === "none" && <p className="mt-2 text-xs text-amber-200">{prediction.reason}</p>}
          {prediction.status === "ready" && (
            <p className="mt-2 text-xs text-white/70">{checkSummary(prediction.check)}</p>
          )}
          {prediction.status === "ready" && (
            <p className="mt-1 text-xs text-amber-200">
              The 4-hour animation is experimental. It only slides today&apos;s rain along: it cannot show storms forming,
              growing or dying, and beyond 1 hour it is usually wrong.
            </p>
          )}
          <p className="mt-2 text-[11px] text-white/50">
            Rain colours: cyan/green light → yellow/orange heavier → red/magenta intense. Dots: 🟡 cloud-to-ground, 🟣
            cloud-to-cloud (last 10 min). Rings: 5 km and 10 km.
          </p>
        </div>

        <section className="card-soft mt-3">
          <Tag kind="observed" />
          <h2 className="mt-2 text-base font-bold">Lightning near {spot.name}</h2>
          {!lightning.data ? (
            <p className="mt-1 text-sm text-white/70">
              {lightning.error ? "Lightning data is unavailable. Assume nothing." : "Loading lightning data…"}
            </p>
          ) : (
            <>
              {near.nearest ? (
                <p className="mt-1 text-sm">
                  Closest strike in the past hour: <strong>{near.nearest.km.toFixed(1)} km</strong> at {clock(near.nearest.at)} (
                  {minutesAgo(near.nearest.at, now)} min ago)
                </p>
              ) : (
                <p className="mt-1 text-sm">
                  {lightningTrusted
                    ? "No strikes in the data received for the past hour. This is not an all-clear."
                    : "Can't tell: lightning data is old, incomplete or not refreshing."}
                </p>
              )}
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                {near.counts.map((c) => (
                  <div key={c.km} className="rounded-2xl py-2" style={{ background: c.n ? "rgba(220,38,38,0.3)" : "rgba(255,255,255,0.08)" }}>
                    <p className="text-xl font-bold">{lightningTrusted || c.n ? c.n : "?"}</p>
                    <p className="text-[10px] text-white/60">within {c.km} km · 30 min</p>
                  </div>
                ))}
              </div>
              {near.latest.length > 0 && (
                <ul className="mt-3 space-y-1 text-xs text-white/80">
                  {near.latest.map((s, i) => (
                    <li key={`${s.time}-${i}`} className="flex justify-between">
                      <span>
                        {clock(s.at)} · {s.type === "G" ? "cloud-to-ground" : "cloud-to-cloud"}
                      </span>
                      <span>{s.km.toFixed(1)} km</span>
                    </li>
                  ))}
                </ul>
              )}
              {!lightningTrusted && (
                <p className="mt-2 text-xs text-amber-200">Lightning data can&apos;t be relied on right now.</p>
              )}
            </>
          )}
        </section>

        <section className="card-soft mt-3">
          <h2 className="text-base font-bold">Thunderstorm risk</h2>
          <p className="mt-1 text-sm font-bold" style={{ color: risk.colour }}>
            {risk.title}
          </p>
          <ul className="mt-1 space-y-1 text-xs text-white/70">
            {risk.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-white/45">Natrix summary of observed lightning and official forecasts.</p>
        </section>

        <section className="card-soft mt-3">
          <Tag kind="natrix" />
          <h2 className="mt-2 text-base font-bold">Rain outlook at {spot.name}</h2>
          {!observed.length ? (
            <p className="mt-1 text-sm text-white/70">
              {radar.error || frameError ? "Radar is unavailable, so there is no rain outlook." : "Loading radar…"}
            </p>
          ) : radarStale ? (
            <p className="mt-1 text-sm text-amber-200">Radar is out of date.</p>
          ) : !inRadar ? (
            <p className="mt-1 text-sm text-white/70">This location is outside the radar picture.</p>
          ) : (
            <>
              {rainNow && <p className="mt-1 text-sm">Latest radar: {rainNow}.</p>}
              {outlook ? (
                <ul className="mt-2 space-y-1 text-sm">
                  {outlook.map((o) => (
                    <li key={o.lead} className="flex justify-between gap-3">
                      <span className="whitespace-nowrap text-white/60">
                        {clock(o.time)}
                        <span className="block text-[11px]">+{o.lead} min</span>
                      </span>
                      <span className="text-right font-semibold">
                        {o.shown}
                        {o.followed && <span className="block text-[11px] font-normal text-white/70">{o.followed}</span>}
                        <span className="block text-[11px] font-normal text-white/55">{o.confidence}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-sm text-white/70">{prediction.reason ?? "Working…"}</p>
              )}
              <p className="mt-2 text-[11px] text-white/50">
                The search area widens further ahead because the rain&apos;s position gets less certain. The &quot;in
                10&quot; figures come from tests while rain was around. Past 2 hours this method has almost no skill, so
                no text outlook is given. Use the official forecast.
              </p>
            </>
          )}
        </section>

        <section className="card-soft mt-3">
          <Tag kind="official" />
          <h2 className="mt-2 text-base font-bold">Next 2 hours · {area?.name ?? "—"}</h2>
          {forecast.data?.twoHour && area ? (
            <>
              <p className={`mt-1 text-lg font-semibold ${twoHourExpired ? "text-white/40 line-through" : ""}`}>{area.forecast}</p>
              <p className="text-[11px] text-white/55">
                {forecast.data.twoHour.validText} · issued {clock(Date.parse(forecast.data.twoHour.issuedAt))}
              </p>
              {twoHourExpired && <p className="mt-1 text-xs text-amber-200">This forecast has expired.</p>}
            </>
          ) : (
            <p className="mt-1 text-sm text-white/70">{forecast.error ? "Forecast unavailable." : "Loading…"}</p>
          )}

          <h2 className="mt-4 text-base font-bold">Next 24 hours · {region}</h2>
          {forecast.data?.day ? (
            <>
              <ul className="mt-1 space-y-1 text-sm">
                {periods.map((p) => (
                  <li key={p.start} className="flex justify-between gap-3">
                    <span className="text-white/60">{p.label}</span>
                    <span className="text-right font-semibold">{p.regions[region] ?? "—"}</span>
                  </li>
                ))}
              </ul>
              {!periods.length && <p className="mt-1 text-xs text-amber-200">This forecast has expired.</p>}
              <p className="mt-1 text-[11px] text-white/55">
                Island-wide: {forecast.data.day.summary}, {forecast.data.day.tempLow}–{forecast.data.day.tempHigh}°C · issued{" "}
                {clock(Date.parse(forecast.data.day.issuedAt))}
              </p>
            </>
          ) : (
            <p className="mt-1 text-sm text-white/70">{forecast.error ? "Forecast unavailable." : "Loading…"}</p>
          )}
        </section>

        <details className="card-soft mt-3 text-xs text-white/70">
          <summary className="cursor-pointer text-sm font-bold text-white">How accurate is the prediction?</summary>
          <p className="mt-2">
            Natrix measures how rain moved over the last 30 minutes and slides it forward. It cannot see storms forming or
            dying, which is very common in Singapore.
          </p>
          <p className="mt-2">
            Tested on {BACKTEST.cases} rainy moments ({BACKTEST.period}), overlap between predicted and actual rain areas
            around Singapore averaged about 35% at 30 minutes, 22% at 1 hour, 12% at 2 hours and 5–7% at 3–4 hours. 100%
            would be perfect. Assuming the rain stood still scored 31%, 19%, 10% and 4–7%, so the method adds only a
            little.
          </p>
          <p className="mt-2">
            The confidence label depends on how well the method did over the previous 30 minutes, which was the best sign
            found of how it would do next. One month of tests is not proof for every season.
          </p>
          <p className="mt-2">
            Tiny isolated dots (radar noise) are filtered out of the picture. Radar can still show false echoes that are
            not rain.
          </p>
        </details>

        <p className="mt-3 text-center text-[11px] text-white/45">
          Contains information from NEA / Meteorological Service Singapore accessed via data.gov.sg under the{" "}
          <a className="underline" href="https://data.gov.sg/open-data-licence" target="_blank" rel="noreferrer">
            Singapore Open Data Licence
          </a>
          . Map and some pool positions © OpenStreetMap contributors; map tiles by OpenFreeMap.
        </p>
      </div>
    </div>
  );
}
