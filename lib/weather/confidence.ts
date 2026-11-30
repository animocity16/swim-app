// How much to trust a prediction, based on measured results, not on guesswork.
//
// Back-test: 409 rainy moments, 12-28 Nov 2026, on the box around Singapore.
// The strongest sign of how good the next prediction would be was how well the same
// method had just done over the previous 30 minutes (rank correlation 0.75 at 30 min,
// 0.65 at 1 h, 0.44 at 2 h; match scores and block counts were all 0.36 or weaker).
// Figures below are the average overlap actually achieved (0 = none, 1 = perfect).
// They come from one month of weather: re-run the test before relying on them long term.

import type { SelfCheck } from "./nowcast";

export type Tier = "good" | "mid" | "poor";

export const BACKTEST = {
  cases: 409,
  period: "12–28 Nov 2026",
  leads: [30, 60, 120, 180, 240],
  overlap: {
    good: [0.59, 0.43, 0.23, 0.14, 0.08],
    mid: [0.4, 0.25, 0.13, 0.07, 0.04],
    poor: [0.2, 0.11, 0.06, 0.05, 0.04],
  } as Record<Tier, number[]>,
};

export function tierFor(check: SelfCheck): Tier {
  return check.moved >= 0.55 ? "good" : check.moved >= 0.3 ? "mid" : "poor";
}

export type Confidence = { text: string; detail: string; colour: string; opacity: number; experimental: boolean };

/** check = null means we could not test the method just now, so the lowest tier is assumed. */
export function confidenceFor(lead: number, check: SelfCheck | null): Confidence {
  const tier = check ? tierFor(check) : "poor";
  const bucket = Math.max(0, BACKTEST.leads.findIndex((l) => lead <= l));
  const overlap = BACKTEST.overlap[tier][bucket];
  const [text, colour, opacity] =
    overlap >= 0.5 ? ["Fair confidence", "#86EFAC", 0.75]
    : overlap >= 0.35 ? ["Limited confidence", "#FDE68A", 0.65]
    : overlap >= 0.2 ? ["Low confidence", "#FDBA74", 0.55]
    : ["Very low confidence", "#FCA5A5", 0.38];
  return {
    text: check ? (text as string) : `${text} (unverified just now)`,
    detail: `Past tests: about ${Math.round(overlap * 100)}% overlap`,
    colour: colour as string,
    opacity: opacity as number,
    experimental: lead > 60,
  };
}

export function checkSummary(check: SelfCheck | null): string {
  if (!check) return "Couldn't test the method on the last 30 minutes (too little rain or missing pictures).";
  const word = { good: "well", mid: "only partly", poor: "badly" }[tierFor(check)];
  return `Last 30 minutes: the method did ${word} (${Math.round(check.moved * 100)}% overlap; assuming the rain stood still scored ${Math.round(check.still * 100)}%).`;
}

// The rain outlook uses two different distances, and the screen must say both.
// It LOOKS for predicted rain in a circle that widens with time (position gets less
// certain): 7, 11 and 19 km. It was TESTED on whether rain then showed within 3 km.
export const OUTLOOK_LEADS = [30, 60, 120] as const;
export type OutlookLead = (typeof OUTLOOK_LEADS)[number];
export const SEARCH_RADIUS_KM: Record<OutlookLead, number> = { 30: 7, 60: 11, 120: 19 };
export const ARRIVAL_RADIUS_KM = 3;

/** 0 = rain over half the circle or more, 1 = some, 2 = a trace, 3 = none. */
export function outlookLevel(share: number): 0 | 1 | 2 | 3 {
  return share >= 0.5 ? 0 : share > 0.05 ? 1 : share > 0 ? 2 : 3;
}

// How often (in 10) rain then showed within 3 km, per level, in past tests made while
// there was rain around Singapore. Level 3 ("none") is "under 1 in 10" throughout.
// Measured 30 Nov 2026 on 409 moments x 28 pools with the radii above:
//   30 min: 86% / 44% / 21% / 4%    1 h: 66% / 33% / 17% / 5%    2 h: 43% / 23% / 14% / 7%
const IN_TEN: Record<OutlookLead, [number, number, number]> = { 30: [9, 4, 2], 60: [7, 3, 2], 120: [4, 2, 1] };

/** share = part of the search circle that has predicted rain. */
export function outlookText(lead: OutlookLead, share: number): { shown: string; followed: string } {
  const level = outlookLevel(share);
  const label = ["Widespread rain", "Some rain", "A little rain", "No rain"][level];
  const times = level === 3 ? "under 1 in 10" : `about ${IN_TEN[lead][level]} in 10`;
  return {
    shown: `${label} predicted within ${SEARCH_RADIUS_KM[lead]} km`,
    followed: `In tests, rain then showed within ${ARRIVAL_RADIUS_KM} km ${times} times`,
  };
}
