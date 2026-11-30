export type RadarBounds = { north: number; south: number; west: number; east: number };

export type RadarResponse = {
  frames: { ts: string; time: string }[]; // oldest first; ts = 202611281525 (SGT)
  bounds: RadarBounds;
  fetchedAt: string;
  upstreamError: boolean;
};

export type Strike = { lat: number; lon: number; time: string; type: "C" | "G" };

export type LightningResponse = {
  strikes: Strike[];
  latestRecord: string | null; // newest time the lightning feed has reported on
  coversFrom: string | null;
  complete: boolean; // true when the whole past hour was retrieved
  fetchedAt: string;
  upstreamError: boolean;
};

export type AreaForecast = { name: string; lat: number; lon: number; forecast: string };

export type PeriodForecast = {
  label: string;
  start: string;
  end: string;
  regions: Record<string, string>;
};

export type ForecastResponse = {
  twoHour: { issuedAt: string; validText: string; validEnd: string; areas: AreaForecast[] } | null;
  day: {
    issuedAt: string;
    validText: string;
    summary: string;
    tempLow: number | null;
    tempHigh: number | null;
    periods: PeriodForecast[];
  } | null;
  fetchedAt: string;
  upstreamError: boolean;
};
