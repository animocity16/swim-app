"use client";

import { useEffect, useState, useCallback, useMemo, type CSSProperties } from "react";
import { useRouter, useParams } from "next/navigation";
import { supabase } from "@/lib/supabaseClient";
import { createWorker } from "tesseract.js";
import { printedNameMatchesSwimmer } from "@/lib/startListParser";

// ─── Types ────────────────────────────────────────────────────────────────────

type UpcomingMeet = {
  id: string;
  name: string;
  location: string | null;
  meet_type: string | null;
  start_date: string;
  end_date: string | null;
  notes: string | null;
};

type MeetEvent = {
  id: string;
  meet_id: string;
  swimmer_name: string;
  event_number: number;
  event_name: string;
  distance: number;
  stroke: string;
  heat: number;
  lane: number;
  seed_time: string | null;
  start_time: string | null;
  warmup_time: string | null;
  // Which calendar day this event is on (YYYY-MM-DD). Start lists only give a
  // clock time, so without this a multi-day meet gets squashed into one "day".
  event_date: string | null;
};

// ─── Meet notes + info pack link ──────────────────────────────────────────────
// The admin "Notes" box can hold plain text and a link to the organiser's info
// pack. Any web address in the notes becomes an "Info pack" button; the rest of
// the text shows as a short summary. Nothing is copied from the pack itself.
function splitNotes(notes: string | null): { text: string; links: string[] } {
  if (!notes) return { text: "", links: [] };
  const links = (notes.match(/https?:\/\/[^\s]+/g) ?? []).map((u) => u.replace(/[.,;)]+$/, ""));
  const text = notes
    .replace(/https?:\/\/[^\s]+/g, "")
    .replace(/\s*Info pack:\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { text, links };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// "2026-11-08" -> "Sun 8 Nov". Built from the parts so the phone's timezone
// can never shift it to the wrong day.
function dayLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return dateStr;
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

// First 10 chars of a date string = YYYY-MM-DD (works for "2026-11-08" and
// "2026-11-08T00:00:00").
function toDateInput(dateStr: string | null | undefined): string {
  return dateStr ? dateStr.slice(0, 10) : "";
}

const NO_DAY = "none";

function formatDateRange(start: string, end: string | null): string {
  const s = new Date(start);
  if (isNaN(s.getTime())) return "";
  const startStr = s.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  if (!end) return startStr + " " + s.getFullYear();
  const e = new Date(end);
  if (isNaN(e.getTime())) return startStr + " " + s.getFullYear();
  return `${startStr} – ${e.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`;
}

// ─── PDF Parser ───────────────────────────────────────────────────────────────

type ParsedEvent = {
  eventNumber: number;
  eventName: string;
  distance: number;
  stroke: string;
  heat: number;
  lane: number;
  seedTime: string | null;
  startTime: string | null;
  swimmerName: string;
};

function parsePDF(text: string, swimmerNames: string[]): ParsedEvent[] {
  const results: ParsedEvent[] = [];
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);

  let currentEvent = { number: 0, name: "", distance: 0, stroke: "" };
  let currentHeat = 0;
  let currentStartTime: string | null = null;

  // Normalise swimmer names for fuzzy matching
  const normalise = (s: string) =>
    s.toLowerCase().replace(/[^a-z\s]/g, "").trim();

  const swimmerNormed = swimmerNames.map((n) => ({
    original: n,
    normed: normalise(n),
    parts: normalise(n).split(/\s+/),
  }));

  function matchSwimmer(lineName: string): string | null {
    // PDF format: "Loh, Mikaela" → try reversed + normal
    const normedLine = normalise(lineName);
    const partsLine = normedLine.split(/\s+/);

    for (const sw of swimmerNormed) {
      // All parts of swimmer name appear in line
      const allMatch = sw.parts.every((p) => partsLine.includes(p));
      if (allMatch) return sw.original;
    }
    return null;
  }

  // Event header pattern: "Event 501 Boys 7-12 50 LC Meter Backstroke"
  const eventRe = /^Event\s+(\d+)\s+.+?(\d+)\s+LC\s+Meter\s+(.+)$/i;
  // Heat header: "Heat 1 of 23 Finals Starts at 09:00 AM"
  // The word "of" gives OCR real trouble - the lowercase "o" often gets read
  // back as the digit "0", turning "5 of 6" into something like "5 0f 6" or
  // "50f6" with no space at all. A plain greedy \d+ after "Heat" would then
  // swallow BOTH digits and read the heat number as "50" instead of "5".
  // Fix: capture the heat number lazily (stop as soon as possible), then
  // explicitly allow zero or more stray "o"/"0" characters before the
  // literal "f" of "of" - so "5 of 6", "5of6", and "5 0f 6" all correctly
  // resolve to heat number 5, not 50.
  const heatStartRe = /^Heat\s+(\d+?)\s*[o0]*f\s*\d+.*?Starts\s*at\s+(\d+:\d+\s*[AP]M)/i;
  const heatOfRe = /^Heat\s+(\d+?)\s*[o0]*f\s*\d+/i;
  const heatRe = /^Heat\s+(\d+)/i;
  // Lane row: "4 Taguchi, Maxwell Shouki 12 SSC 34.31" (SSC-style meets)
  //        or "6 Loh, Mikaela W10 SSC 5:51.09 G" (SwimFaster/SAQSFA-style
  //        meets, which write age as a gender letter + number combined, and
  //        tack a Gold/Silver/Bronze tier letter on the end)
  // - Age accepts an optional leading M/W before the digits.
  // - Team code is matched case-insensitively (/i) - OCR often reads
  //   printed team codes like "SSC" back as lowercase "ssc".
  // - No longer anchored to end-of-line after the time - trailing junk
  //   (an OCR underscore, or a real G/S/B tier letter) no longer stops the
  //   whole line from matching.
  const laneRe = /^(\d)\s+(.+?)\s+[MW]?\d+\s+[A-Z0-9\-]+\s+([\d:]+\.?\d*|NT)/i;

  for (const line of lines) {
    // Event header
    const evMatch = line.match(eventRe);
    if (evMatch) {
      const distance = parseInt(evMatch[2]);
      const strokeRaw = evMatch[3].trim();
      currentEvent = {
        number: parseInt(evMatch[1]),
        name: `${distance}m ${strokeRaw}`,
        distance,
        stroke: strokeRaw,
      };
      currentHeat = 0;
      currentStartTime = null;
      continue;
    }

    // Heat with start time
    const heatStartMatch = line.match(heatStartRe);
    if (heatStartMatch) {
      currentHeat = parseInt(heatStartMatch[1]);
      currentStartTime = heatStartMatch[2];
      continue;
    }

    // Same "N of M" heat line, just without a "Starts at" time attached
    // (e.g. a heat header repeated after a page break). Tried before the
    // bare heatRe fallback so we still get the o/0 correction.
    const heatOfMatch = line.match(heatOfRe);
    if (heatOfMatch) {
      currentHeat = parseInt(heatOfMatch[1]);
      continue;
    }

    // Heat without start time or "of M" (rare continuation-style header)
    const heatMatch = line.match(heatRe);
    if (heatMatch) {
      currentHeat = parseInt(heatMatch[1]);
      continue;
    }

    // OCR sometimes splits "Heat 5 of 6 Finals Starts at 11:35 AM" across
    // TWO separate lines instead of one - e.g. "Heat 5 of 6 Finals" and
    // "Starts at 11:35 AM" land as their own lines. heatStartRe above only
    // catches the time when it's on the same line as the heat number, so
    // this catches it standalone too, wherever it lands.
    const startsAtMatch = line.match(/Starts\s*at\s+(\d+:\d+\s*[AP]M)/i);
    if (startsAtMatch) {
      currentStartTime = startsAtMatch[1];
      continue;
    }

    // Lane row — check if any swimmer matches
    if (currentEvent.number > 0 && currentHeat > 0) {
      const laneMatch = line.match(laneRe);
      if (laneMatch) {
        const lane = parseInt(laneMatch[1]);
        const namePart = laneMatch[2];
        const seedRaw = laneMatch[3];
        const matched = matchSwimmer(namePart);
        if (matched) {
          results.push({
            eventNumber: currentEvent.number,
            eventName: currentEvent.name,
            distance: currentEvent.distance,
            stroke: currentEvent.stroke,
            heat: currentHeat,
            lane,
            seedTime: seedRaw === "NT" ? null : seedRaw,
            startTime: currentStartTime,
            swimmerName: matched,
          });
        }
      }
    }
  }

  return results;
}

// ─── Central start list (uploaded once by the admin) ─────────────────────────
// The admin uploads each day's start list PDF in /admin/meets, which saves every
// swimmer into the shared table meet_start_list_entries. Each time a parent opens
// a meet, we look for THEIR OWN swimmers (My Swimmers only, not the Following
// list) in that table and copy the matching races into their meet_events - the
// exact same rows, and the exact same table, the parent's own PDF upload creates.
// So the rest of this page (day plan, fuel plan, warm-up, edit) works unchanged.
//
// Rules:
//  - events a parent already has (from their own upload or an earlier sync) are
//    never overwritten, so their warm-up times and edits are safe
//  - an event a parent deletes is remembered on that device and not re-added

type CentralEntry = {
  event_date: string;
  event_number: number;
  event_name: string;
  distance: number | null;
  stroke: string | null;
  heat: number;
  lane: number;
  seed_time: string | null;
  start_time: string | null;
  swimmer_name: string;
};

function dismissedKey(meetId: string) {
  return `natrix:dismissed-start-list:${meetId}`;
}

function readDismissed(meetId: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(dismissedKey(meetId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function rememberDismissed(meetId: string, swimmerName: string, eventNumber: number) {
  try {
    const set = readDismissed(meetId);
    set.add(`${swimmerName}|${eventNumber}`);
    window.localStorage.setItem(dismissedKey(meetId), JSON.stringify([...set]));
  } catch {
    // private window / blocked storage: the event may reappear, nothing breaks
  }
}

// Returns how many races were added for this parent.
async function syncCentralStartList(
  meetId: string,
  ownSwimmerNames: string[],
  existing: { swimmer_name: string; event_number: number }[]
): Promise<number> {
  if (ownSwimmerNames.length === 0) return 0;

  const entries: CentralEntry[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("meet_start_list_entries")
      .select("event_date, event_number, event_name, distance, stroke, heat, lane, seed_time, start_time, swimmer_name")
      .eq("meet_id", meetId)
      .order("event_number", { ascending: true })
      .range(from, from + 999);
    if (error || !data) return 0;
    entries.push(...(data as CentralEntry[]));
    if (data.length < 1000) break;
    from += 1000;
  }
  if (entries.length === 0) return 0;

  const have = new Set(existing.map((e) => `${e.swimmer_name}|${e.event_number}`));
  const dismissed = readDismissed(meetId);
  const wordCount = (n: string) => n.trim().split(/\s+/).length;

  const rows: Record<string, unknown>[] = [];
  for (const en of entries) {
    // If two of the parent's swimmers both match (e.g. "Lee Wei" and "Lee Wei Jie"),
    // the one with the longer, more specific name wins.
    let best: string | null = null;
    for (const name of ownSwimmerNames) {
      if (!printedNameMatchesSwimmer(en.swimmer_name, name)) continue;
      if (best === null || wordCount(name) > wordCount(best)) best = name;
    }
    if (best === null) continue;

    const key = `${best}|${en.event_number}`;
    if (have.has(key) || dismissed.has(key)) continue;
    have.add(key);

    rows.push({
      meet_id: meetId,
      swimmer_name: best,
      event_number: en.event_number,
      event_name: en.event_name,
      distance: en.distance ?? 0,
      stroke: en.stroke ?? "",
      heat: en.heat,
      lane: en.lane,
      seed_time: en.seed_time,
      start_time: en.start_time,
      event_date: en.event_date,
    });
  }
  if (rows.length === 0) return 0;

  // ignoreDuplicates: only ADD missing races, never overwrite one that exists.
  const { error } = await supabase
    .from("meet_events")
    .upsert(rows, { onConflict: "meet_id,swimmer_name,event_number", ignoreDuplicates: true });
  return error ? 0 : rows.length;
}

// ─── PDF text-layer extraction (fast path, runs in the browser) ─────────────
// Some start lists export with a real, selectable text layer, in which case
// we can read it directly - instant and free, no OCR needed.
//
// HY-TEK Meet Manager start lists are often printed in TWO newspaper-style
// columns per page (left column top-to-bottom, then right column top-to-bottom)
// to save paper. If we naively group text into rows purely by y-coordinate,
// a left-column row and a right-column row that happen to sit at the same
// page height get sorted left-to-right and glued into ONE line - silently
// merging two unrelated heats and scrambling the event/heat state our line
// parser relies on.
//
// Fix: detect the column gap on each page, split items into left/right
// columns BEFORE row-grouping, and process each column as its own top-to-
// bottom line stream - matching the actual human reading order of the page.

async function getPdfjs() {
  const pdfjsLib = await import("pdfjs-dist");
  // Point the worker at a plain static file in /public instead of relying
  // on the bundler to auto-detect `new URL("pdfjs-dist/...", import.meta.url)`
  // and package the worker for us. That auto-detection is built for literal
  // `new Worker(new URL(...))` calls; pdf.js constructs its worker
  // differently internally, so Next.js was never actually bundling the real
  // worker file - the browser silently loaded a broken/missing script, and
  // pdf.js only surfaced that later as a cryptic "undefined is not a
  // function" the first time something tried to actually use the worker.
  // A static file at a known path sidesteps bundler detection entirely.
  pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  return pdfjsLib;
}

async function extractTextFromTextLayer(file: File): Promise<string> {
  const pdfjsLib = await getPdfjs();
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  let fullText = "";

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();

    type Item = { str: string; x: number; y: number };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: Item[] = (content.items as any[])
      .filter((it) => "str" in it && it.str.trim() !== "")
      .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5] }));

    if (items.length === 0) continue;

    const xs = [...new Set(items.map((it) => it.x))].sort((a, b) => a - b);
    let splitX: number | null = null;
    if (xs.length > 1) {
      const pageWidth = xs[xs.length - 1] - xs[0];
      let maxGap = 0;
      let gapMid = 0;
      for (let j = 1; j < xs.length; j++) {
        const gap = xs[j] - xs[j - 1];
        const mid = xs[j - 1] + gap / 2;
        const relPos = pageWidth > 0 ? (mid - xs[0]) / pageWidth : 0;
        if (gap > maxGap && relPos > 0.35 && relPos < 0.65) {
          maxGap = gap;
          gapMid = mid;
        }
      }
      if (maxGap > 40) {
        splitX = gapMid;
      }
    }

    // Guard against false-positive column detection: a single WIDE TABLE
    // (Lane | Name | Age | Team | Seed Time spread across the page width)
    // creates the same kind of big horizontal gap a genuine two-column
    // page does. But unlike a real two-column layout - where the left and
    // right blocks are two completely independent, unrelated flows of
    // content that never line up vertically - a wide table has left-side
    // and right-side content sitting at the EXACT SAME height, row after
    // row (the "Seed Time" for a row is printed level with that row's
    // "Name"). Check how many left-side rows have a right-side item at
    // the same y-coordinate; if most do, this isn't two columns, it's one
    // table, and splitting it would tear every row in half and scramble
    // the reading order.
    if (splitX !== null) {
      const leftYs = new Set(
        items.filter((it) => it.x < (splitX as number)).map((it) => Math.round(it.y / 3) * 3)
      );
      const rightYs = new Set(
        items.filter((it) => it.x >= (splitX as number)).map((it) => Math.round(it.y / 3) * 3)
      );
      let sharedY = 0;
      for (const y of leftYs) if (rightYs.has(y)) sharedY++;
      const overlapRatio = leftYs.size > 0 ? sharedY / leftYs.size : 0;
      if (overlapRatio > 0.4) {
        splitX = null; // false alarm - single wide table, not two columns
      }
    }

    const columns: Item[][] =
      splitX === null
        ? [items]
        : [
            items.filter((it) => it.x < (splitX as number)),
            items.filter((it) => it.x >= (splitX as number)),
          ];

    const pageLines: string[] = [];
    const Y_TOLERANCE = 2;

    for (const colItems of columns) {
      if (colItems.length === 0) continue;
      const sorted = [...colItems].sort((a, b) => b.y - a.y || a.x - b.x);
      const rows: Item[][] = [];
      for (const item of sorted) {
        const row = rows.find((r) => Math.abs(r[0].y - item.y) <= Y_TOLERANCE);
        if (row) row.push(item);
        else rows.push([item]);
      }
      const colLines = rows.map((row) =>
        row.sort((a, b) => a.x - b.x).map((it) => it.str).join(" ")
      );
      pageLines.push(...colLines);
    }

    fullText += pageLines.join("\n") + "\n";
  }

  return fullText;
}

// ─── OCR fallback (scanned / image-only PDFs) ────────────────────────────────
// Some start lists have NO real text layer at all - the whole results table
// is a single full-page image per page, with only a tiny caption as actual
// text. Text extraction has nothing real to return in that case, so we
// render each page to a canvas and run OCR on it instead, splitting into
// left/right halves first to preserve the same two-column reading order as
// the text-layer path above. This all runs in the browser - no server
// timeout risk, just a wait while your phone/laptop does the work.

// Canvas → Blob, wrapped as a Promise. Tesseract's worker runs in a separate
// thread and talks to the page via postMessage, which can carry a Blob but
// can't carry a live <canvas> element - handing it a raw canvas is what was
// throwing "undefined is not a function" on iOS Safari.
function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not convert page image to a blob for OCR."));
    }, "image/png");
  });
}

async function extractTextViaOcr(
  file: File,
  onProgress?: (message: string) => void
): Promise<string> {
  const pdfjsLib = await getPdfjs();
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;

  const worker = await createWorker("eng", 1, {
    logger: (m: any) => {
      if (m.status === "recognizing text") {
        onProgress?.(`Reading text (${Math.round(m.progress * 100)}%)...`);
      }
    },
  });
  await (worker as any).setParameters({ tessedit_pageseg_mode: "6" });

  let fullText = "";
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      onProgress?.(`Reading page ${i} of ${pdf.numPages} (this can take a bit)...`);

      const page = await pdf.getPage(i);
      const scale = 3; // higher scale = sharper text = better OCR accuracy
      const viewport = page.getViewport({ scale });

      const pageCanvas = document.createElement("canvas");
      pageCanvas.width = viewport.width;
      pageCanvas.height = viewport.height;
      const pageCtx = pageCanvas.getContext("2d")!;
      // annotationMode: DISABLE skips rendering highlight/comment overlays
      // onto this image. Meets often send start lists with a swimmer's row
      // highlighted so parents can find their kid at a glance - great for a
      // human eye, but the colored overlay lowers the contrast OCR needs
      // and can make exactly the highlighted row unreadable while every
      // plain white row around it reads fine. Skipping annotations here
      // renders the page as if it were never highlighted, which is what we
      // want for OCR - this only affects the internal image OCR reads, not
      // anything shown to the user.
      await page.render({
        canvasContext: pageCtx,
        viewport,
        canvas: pageCanvas,
        annotationMode: 0, // AnnotationMode.DISABLE
      }).promise;

      const halfWidth = Math.floor(pageCanvas.width / 2);
      const halves: [number, number][] = [
        [0, halfWidth],
        [halfWidth, pageCanvas.width - halfWidth],
      ];

      for (const [startX, w] of halves) {
        const colCanvas = document.createElement("canvas");
        colCanvas.width = w;
        colCanvas.height = pageCanvas.height;
        const colCtx = colCanvas.getContext("2d")!;
        colCtx.drawImage(pageCanvas, startX, 0, w, pageCanvas.height, 0, 0, w, pageCanvas.height);

        const blob = await canvasToBlob(colCanvas);
        const { data: ocrData } = await worker.recognize(blob);
        fullText += ocrData.text + "\n";
      }
    }
  } finally {
    await worker.terminate();
  }

  return fullText;
}

async function extractStartListText(
  file: File,
  onProgress?: (message: string) => void
): Promise<{ text: string; usedOcr: boolean; textLayerError: string | null; textLayerChars: number }> {
  onProgress?.("Reading PDF text...");

  // The text-layer attempt is wrapped so that ANY failure here (not just
  // "no text found") falls through to OCR rather than failing the whole
  // upload - text-layer reading is a nice-to-have fast path, OCR is the
  // path that actually has to work for image-only PDFs like this one.
  // The error (if any) and character count are captured and surfaced in
  // the debug panel - without them there's no way to tell, from the app
  // alone, WHY a PDF with a perfectly good text layer still fell back to
  // OCR (which is otherwise invisible - OCR output can look plausible
  // while quietly getting individual characters wrong).
  let textLayerResult = "";
  let textLayerError: string | null = null;
  try {
    textLayerResult = await extractTextFromTextLayer(file);
  } catch (err) {
    textLayerError = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
    console.error("Text-layer extraction failed, falling back to OCR:", err);
  }

  // Heuristic: a real text layer for a start list should contain at least
  // one "Event ..." header. If it doesn't, there's no usable text layer -
  // the PDF is image-only - so fall back to OCR.
  const looksLikeRealTextLayer = /Event\s+\d+/i.test(textLayerResult);
  if (looksLikeRealTextLayer) {
    return { text: textLayerResult, usedOcr: false, textLayerError: null, textLayerChars: textLayerResult.length };
  }

  onProgress?.("No readable text found - running OCR instead...");
  const ocrResult = await extractTextViaOcr(file, onProgress);
  return { text: ocrResult, usedOcr: true, textLayerError, textLayerChars: textLayerResult.length };
}

// ─── Fuel Plan (nutrition timing) ──────────────────────────────────────────
// A deterministic, rule-based fueling timeline built from the warm-up and
// race times already saved on each event — no external AI call, no per-use
// cost, works offline. Built once per SWIMMER, chaining every event they
// have that day into one timeline, instead of resetting to a fresh
// "pre-race" plan for each individual event — a later race needs to know
// an earlier one already happened (recovery + refuel), not restart the day.

type PlanItem = {
  t: number; // minutes from midnight
  label: string;
  detail: string;
  race?: boolean;
};

type PlanInputEvent = {
  name: string;
  warmup: string | null;
  start: string | null;
};

function parseTimeToMinutes(str: string | null | undefined): number | null {
  if (!str) return null;
  const s = str.trim();

  // "7:30 AM" / "7:30am" / "7:30 a.m." — 12-hour, AM/PM required
  let m = s.match(/^(\d{1,2}):(\d{2})\s*([AaPp])\.?[Mm]?\.?$/);
  if (m) {
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 1 || h > 12 || min > 59) return null;
    const isPM = m[3].toUpperCase() === "P";
    if (isPM && h !== 12) h += 12;
    if (!isPM && h === 12) h = 0;
    return h * 60 + min;
  }

  // "10:15" / "14:30" — bare 24-hour clock, no AM/PM typed. Common when
  // someone's in a hurry poolside and just types the number they see.
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
  }

  return null;
}

function formatMinutesToTime(mins: number): string {
  const wrapped = ((mins % 1440) + 1440) % 1440;
  let h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${String(m).padStart(2, "0")} ${ap}`;
}

function buildDayPlan(events: PlanInputEvent[]): PlanItem[] {
  const withTimes = events.map((e) => ({
    name: e.name,
    w: e.warmup ? parseTimeToMinutes(e.warmup) : null,
    s: parseTimeToMinutes(e.start),
  }));

  const sorted = withTimes
    .filter((e) => e.s !== null)
    .sort((a, b) => (a.s as number) - (b.s as number))
    .map((e) => ({ ...e, wEstimated: false, wFlipped: false })) as {
    name: string;
    w: number | null;
    s: number;
    wEstimated: boolean;
    wFlipped: boolean;
  }[];

  if (sorted.length === 0) return [];

  // Fill in any missing warm-up times BEFORE building the plan. Without this,
  // an event with no warm-up saved skipped its whole lead-up (breakfast,
  // fluids, warm-up) and the day just started with "Race".
  //   1. If an earlier event has a warm-up and this race follows within
  //      3 hours, it's the same session - share that warm-up.
  //   2. Otherwise guess a warm-up 60 minutes before the race and mark it
  //      as estimated so the plan can say so.
  // A warm-up can't happen AFTER its own race. That almost always means
  // AM/PM got typed the wrong way round (e.g. 8:25 PM for a 9:55 AM race), so
  // try flipping it by 12 hours. If that doesn't make sense either, throw it
  // away and let it be estimated below.
  sorted.forEach((ev) => {
    if (ev.w === null || ev.w < ev.s - 5) return;
    const flipped = ev.w - 720;
    if (flipped >= 0 && flipped < ev.s - 5 && ev.s - flipped <= 240) {
      ev.w = flipped;
      ev.wFlipped = true;
    } else {
      ev.w = null;
    }
  });

  sorted.forEach((ev, i) => {
    if (ev.w !== null) return;
    const prev = i > 0 ? sorted[i - 1] : null;
    if (prev && prev.w !== null && ev.s - prev.w <= 180) {
      ev.w = prev.w;
      return;
    }
    const guess = ev.s - 60;
    if (!prev || guess > prev.s + 20) {
      ev.w = guess;
      ev.wEstimated = true;
    } else if (prev.w !== null) {
      ev.w = prev.w;
    }
  });

  const out: PlanItem[] = [];
  let lastWarmup: number | null = null;

  sorted.forEach((ev, i) => {
    // New warm-up block (first event, or a later distinct warm-up time —
    // e.g. a second session that afternoon) gets the full pre-race lead-up.
    // Skipped entirely if this event has no warm-up time saved at all.
    if (ev.w !== null && ev.w !== lastWarmup) {
      // Guard against a meal/fluids step landing before whatever was
      // already scheduled (e.g. a second warm-up added too soon after the
      // last race to fit a full 90-minute lead-up) — skip a step rather
      // than show it before something that's already happened.
      let cursor = out.length ? out[out.length - 1].t : -Infinity;

      const leadMealT = ev.w - 90;
      if (leadMealT > cursor + 5) {
        // Before ~10am this IS breakfast, not a snack — call it what it
        // is. A later session (afternoon warm-up) gets the lighter framing
        // since they'll have already had a real breakfast earlier.
        const isBreakfastHour = leadMealT < 600; // before 10:00 AM
        out.push(
          isBreakfastHour
            ? {
                t: leadMealT,
                label: "Breakfast",
                detail:
                  "A proper breakfast, not just a nibble — rice porridge with a bit of egg, oats, or bread with a boiled egg. Keep it low in fat and fibre so it's settled by warm-up.",
              }
            : {
                t: leadMealT,
                label: "Light meal",
                detail:
                  "A small bowl of rice or noodles, a sandwich, or fruit with a few crackers. Keep it light and low-fat this close to warm-up.",
              }
        );
        cursor = leadMealT;
      }

      if (ev.w - 20 > cursor + 5) {
        out.push({
          t: ev.w - 20,
          label: "Top up fluids",
          detail: "A few sips of water, or diluted 100Plus / Pocari Sweat.",
        });
        cursor = ev.w - 20;
      }

      out.push({
        t: ev.w,
        label: "Warm-up",
        detail:
          "Water only from here — sip, don't gulp." +
          (ev.wFlipped
            ? " (The saved warm-up time was after the race, so we read it as AM instead of PM — check it on the event card.)"
            : ev.wEstimated
              ? " (Warm-up time is a guess — add the real one on the event card to fine-tune this plan.)"
              : ""),
      });
      lastWarmup = ev.w;

      // The stretch between warm-up finishing and the FIRST race of this
      // block — worth a small top-up if there's real time to kill, just a
      // sip if it's a short wait.
      const leadGap = ev.s - ev.w;
      if (leadGap >= 40) {
        out.push({
          t: ev.w + Math.round(leadGap / 2),
          label: "Quick energy top-up",
          detail:
            "A couple of kurma (dates), a Glucolin tablet, or a small handful of raisins, plus a sip of 100Plus. Keep it small.",
        });
      } else if (leadGap >= 15) {
        out.push({
          t: ev.w + Math.round(leadGap / 2),
          label: "Sip only",
          detail: "Small sips of water — not much of a wait, no need for food.",
        });
      }
    }

    // A "kitchen closed" reminder before every race, not just the first —
    // only shown if it doesn't sit right on top of the checkpoint before it.
    const lastT = out.length ? out[out.length - 1].t : ev.s - 60;
    if (ev.s - 10 > lastT + 5) {
      out.push({
        t: ev.s - 10,
        label: "Final sips",
        detail: "Last small sip of water. No new food from here — settle in and get ready.",
      });
    }

    out.push({ t: ev.s, label: `Race — ${ev.name}`, detail: "Good luck!", race: true });

    const next = sorted[i + 1];
    if (next) {
      const gap = next.s - ev.s;
      if (next.w !== ev.w) {
        // Next event has its own later warm-up (new session) — treat this
        // as a real recovery window, sized to however long they've got.
        const detail =
          gap > 120
            ? "Proper recovery meal — a small bowl of rice or noodles with some protein (chicken, egg, fish), or a sandwich. You've got time before the next warm-up."
            : "A Milo packet or soy milk (Yeo's/Vitasoy) plus a banana or small bun, to recover before the next warm-up.";
        out.push({ t: ev.s + 15, label: "Recovery", detail });
      } else if (gap >= 40) {
        out.push({
          t: ev.s + Math.round(gap / 2),
          label: "Recovery + refuel",
          detail:
            "You just raced — a couple of kurma (dates), a Glucolin tablet, or a small handful of raisins, plus a sip of 100Plus before the next one.",
        });
      } else if (gap >= 15) {
        out.push({
          t: ev.s + Math.round(gap / 2),
          label: "Sip only",
          detail: "Next race is close behind — small sips of water, nothing solid.",
        });
      } else {
        out.push({
          t: ev.s + 3,
          label: "Straight into the next one",
          detail: "Barely any gap — just a sip of water if there's time.",
        });
      }
    } else {
      // Last event of the day
      out.push({
        t: ev.s + 30,
        label: "Recovery",
        detail: "A Milo packet or soy milk (Yeo's/Vitasoy), plus a banana or small bun. Day's done — nice work.",
      });
    }
  });

  // Belt-and-braces: always hand back a chronologically sorted list, so the
  // display can never end up out of order no matter how entries were built.
  return out.sort((a, b) => a.t - b.t);
}

// ─── New-look design tokens (matches Settings/Swimmers/Dashboard/Compare/Meets) ─

const CARD: React.CSSProperties = {
  background: "rgba(255,255,255,0.96)",
  border: "1px solid rgba(255,255,255,0.9)",
  boxShadow: "0 10px 24px rgba(0,25,55,0.10)",
};
const INK = "#0B2A54";
const MUTED = "#71859A";
const ACCENT = "var(--natrix-font-colour, #168AE8)";

function FuelPlanTimeline({ items }: { items: PlanItem[] }) {
  if (items.length === 0) {
    return (
      <p style={{ fontSize: "12px", color: MUTED }}>
        Add a warm-up and at least one event with a time to see a fuel plan.
      </p>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {items.map((item, i) => (
        <div key={i} style={{ display: "flex", gap: "10px", padding: "6px 0" }}>
          <div
            style={{
              flexShrink: 0,
              width: "62px",
              fontSize: "11px",
              fontWeight: 700,
              color: item.race ? "#0369A1" : "#B45309",
              paddingTop: "1px",
            }}
          >
            {formatMinutesToTime(item.t)}
          </div>
          <div style={{ flexShrink: 0, width: "14px", display: "flex", flexDirection: "column", alignItems: "center" }}>
            <div
              style={{
                width: item.race ? "10px" : "8px",
                height: item.race ? "10px" : "8px",
                borderRadius: "50%",
                background: item.race ? "#0369A1" : "#D97706",
                marginTop: "3px",
              }}
            />
            {i < items.length - 1 && (
              <div style={{ flex: 1, width: "1px", background: "#E1EDF5", marginTop: "3px" }} />
            )}
          </div>
          <div style={{ flex: 1, paddingBottom: "2px" }}>
            <p
              style={{
                fontSize: "12.5px",
                fontWeight: 700,
                margin: "0 0 2px",
                color: item.race ? "#0369A1" : INK,
              }}
            >
              {item.race ? "🏁 " : ""}
              {item.label}
            </p>
            <p style={{ fontSize: "11.5px", color: MUTED, lineHeight: 1.4, margin: 0 }}>
              {item.detail}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Quick Fuel Planner (manual, no events required) ───────────────────────
// A free-form, ordered list of warm-ups + events typed in by hand — for
// planning ahead before a start list is uploaded, or a meet not tracked in
// the app at all. Runs through the exact same buildDayPlan logic as the
// automatic per-swimmer version, so the two can never disagree with each
// other. Collapsed by default so it stays out of the way for anyone who
// doesn't need it.

type QuickPlannerRow = { type: "warmup" | "event"; time: string; name?: string };

function QuickFuelPlanner() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<QuickPlannerRow[]>([
    { type: "warmup", time: "" },
    { type: "event", time: "", name: "" },
  ]);
  const [items, setItems] = useState<PlanItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  function updateRow(i: number, field: "time" | "name", value: string) {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, [field]: value } : r)));
  }

  function removeRow(i: number) {
    setRows((prev) => prev.filter((_, idx) => idx !== i));
  }

  function addRow(type: "warmup" | "event") {
    setRows((prev) => [
      ...prev,
      type === "warmup" ? { type: "warmup", time: "" } : { type: "event", time: "", name: "" },
    ]);
  }

  function compute() {
    const parsed = rows.map((row, i) => ({ ...row, rowNum: i + 1, t: parseTimeToMinutes(row.time) }));
    const unreadable = parsed.filter((r) => r.t === null && (r.time ?? "").trim() !== "");

    if (unreadable.length > 0) {
      setError(
        `Couldn't read the time on row ${unreadable.map((r) => r.rowNum).join(", ")} — try a format like 7:30 AM or 19:30.`
      );
      setItems(null);
      return;
    }

    // Sort chronologically rather than trusting the order rows were added
    // in — so a warm-up tapped in via "+ Warm-up" (which always adds to the
    // bottom of the list) still lands in the right place in the timeline.
    const usable = parsed
      .filter((r) => r.t !== null)
      .sort((a, b) => (a.t as number) - (b.t as number));

    let currentWarmup: string | null = null;
    const events: PlanInputEvent[] = [];
    usable.forEach((row) => {
      if (row.type === "warmup") {
        currentWarmup = row.time;
      } else {
        events.push({
          name: row.name?.trim() || `Event ${events.length + 1}`,
          warmup: currentWarmup,
          start: row.time,
        });
      }
    });

    const built = buildDayPlan(events);
    if (built.length === 0) {
      setError("Add at least one event with a valid time (e.g. 9:15 AM) to see a plan.");
      setItems(null);
      return;
    }
    setError(null);
    setItems(built);
  }

  const rowTagStyle: CSSProperties = {
    flexShrink: 0,
    width: "66px",
    fontSize: "9.5px",
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    textAlign: "center",
    padding: "8px 4px",
    borderRadius: "10px",
  };

  const rowInputStyle: CSSProperties = {
    background: "#F7FAFC",
    border: "1px solid #DFEAF2",
    borderRadius: "10px",
    padding: "8px 10px",
    color: INK,
    fontSize: "12px",
    outline: "none",
  };

  return (
    <div className="rounded-2xl overflow-hidden" style={CARD}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "13px 14px",
          background: "none",
          border: "none",
          cursor: "pointer",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span>🍌</span>
          <span style={{ fontSize: "13.5px", fontWeight: 700, color: INK }}>Quick fuel plan</span>
        </span>
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s" }}
        >
          <path d="M4 6L8 10L12 6" stroke="#B7C9D8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div style={{ padding: "0 14px 16px" }}>
          <p style={{ fontSize: "11.5px", color: MUTED, margin: "0 0 12px" }}>
            No start list yet? Type in warm-up and event times by hand to get a plan early.
          </p>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
            {rows.map((row, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <div
                  style={{
                    ...rowTagStyle,
                    background: row.type === "warmup" ? "#EAF6FE" : "#FEF3E2",
                    color: row.type === "warmup" ? "#0369A1" : "#B45309",
                  }}
                >
                  {row.type === "warmup" ? "Warm-up" : "Event"}
                </div>

                <input
                  type="text"
                  placeholder="7:30 AM"
                  value={row.time}
                  onChange={(e) => updateRow(i, "time", e.target.value)}
                  style={{ ...rowInputStyle, flexShrink: 0, width: "88px" }}
                />

                {row.type === "event" ? (
                  <input
                    type="text"
                    placeholder="e.g. 200m Freestyle"
                    value={row.name ?? ""}
                    onChange={(e) => updateRow(i, "name", e.target.value)}
                    style={{ ...rowInputStyle, flex: 1, minWidth: 0 }}
                  />
                ) : (
                  <div style={{ flex: 1, minWidth: 0, padding: "8px 10px", color: "#B7C9D8", fontSize: "12px" }}>
                    — swimmer&apos;s own warm-up —
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => removeRow(i)}
                  title="Remove"
                  style={{
                    flexShrink: 0,
                    background: "none",
                    border: "none",
                    color: "#B7C9D8",
                    fontSize: "15px",
                    cursor: "pointer",
                    padding: "2px 4px",
                    lineHeight: 1,
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
            <button
              type="button"
              onClick={() => addRow("warmup")}
              style={{
                flex: 1,
                textAlign: "center",
                background: "#F7FAFC",
                border: "1px solid #E1EDF5",
                borderRadius: "8px",
                padding: "8px",
                color: MUTED,
                fontSize: "11px",
                cursor: "pointer",
              }}
            >
              + Warm-up
            </button>
            <button
              type="button"
              onClick={() => addRow("event")}
              style={{
                flex: 1,
                textAlign: "center",
                background: "#F7FAFC",
                border: "1px solid #E1EDF5",
                borderRadius: "8px",
                padding: "8px",
                color: MUTED,
                fontSize: "11px",
                cursor: "pointer",
              }}
            >
              + Event
            </button>
          </div>

          <button
            type="button"
            onClick={compute}
            style={{
              width: "100%",
              background: ACCENT,
              border: "none",
              color: "#fff",
              fontSize: "12.5px",
              fontWeight: 700,
              borderRadius: "12px",
              padding: "10px",
              cursor: "pointer",
            }}
          >
            ✨ Get fuel plan
          </button>

          {error && <p style={{ fontSize: "12px", color: "#C0392B", marginTop: "12px" }}>{error}</p>}

          {items && (
            <div style={{ marginTop: "14px", paddingTop: "14px", borderTop: "1px dashed #E1EDF5" }}>
              <FuelPlanTimeline items={items} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Skeleton ─────────────────────────────────────────────────────────────────

function SkeletonCard() {
  return (
    <div style={{
      height: "72px",
      background: "rgba(255,255,255,0.6)",
      border: "1px solid rgba(255,255,255,0.8)",
      borderRadius: "20px",
      animation: "pulse 2s ease-in-out infinite",
    }} />
  );
}

// ─── Event Card ───────────────────────────────────────────────────────────────

function EventCard({
  event,
  onWarmupSaved,
  onDeleted,
  onUpdated,
}: {
  event: MeetEvent;
  onWarmupSaved: (eventId: string, value: string | null) => void;
  onDeleted: (eventId: string) => void;
  onUpdated: (eventId: string, updates: Partial<MeetEvent>) => void;
}) {
  const [warmup, setWarmup] = useState(event.warmup_time ?? "");
  const [saving, setSaving] = useState(false);

  const [editing, setEditing] = useState(false);
  const [editHeat, setEditHeat] = useState(String(event.heat));
  const [editLane, setEditLane] = useState(String(event.lane));
  const [editSeedTime, setEditSeedTime] = useState(event.seed_time ?? "");
  const [editDay, setEditDay] = useState(toDateInput(event.event_date));
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  async function save() {
    const trimmed = warmup.trim();
    if (trimmed === (event.warmup_time ?? "")) return;
    setSaving(true);
    const { error } = await supabase
      .from("meet_events")
      .update({ warmup_time: trimmed || null })
      .eq("id", event.id);
    setSaving(false);
    if (!error) onWarmupSaved(event.id, trimmed || null);
  }

  function startEdit() {
    setEditHeat(String(event.heat));
    setEditLane(String(event.lane));
    setEditSeedTime(event.seed_time ?? "");
    setEditDay(toDateInput(event.event_date));
    setEditError(null);
    setEditing(true);
  }

  async function saveEdit() {
    const heatNum = parseInt(editHeat, 10);
    const laneNum = parseInt(editLane, 10);

    if (!Number.isFinite(heatNum) || heatNum <= 0) {
      setEditError("Heat must be a positive number.");
      return;
    }
    if (!Number.isFinite(laneNum) || laneNum < 0) {
      setEditError("Lane must be a number.");
      return;
    }

    const trimmedSeed = editSeedTime.trim();
    setEditSaving(true);
    setEditError(null);

    const updates = {
      heat: heatNum,
      lane: laneNum,
      seed_time: trimmedSeed || null,
      event_date: editDay || null,
    };
    const { error } = await supabase.from("meet_events").update(updates).eq("id", event.id);

    setEditSaving(false);
    if (error) {
      setEditError(error.message);
      return;
    }
    onUpdated(event.id, updates);
    setEditing(false);
  }

  async function handleDelete() {
    const confirmed = window.confirm(
      `Remove ${event.event_name} (Event ${event.event_number}) from this swimmer's schedule? This can't be undone.`
    );
    if (!confirmed) return;

    setDeleting(true);
    const { error } = await supabase.from("meet_events").delete().eq("id", event.id);
    setDeleting(false);

    if (!error) {
      onDeleted(event.id);
    } else {
      window.alert(`Couldn't delete this event: ${error.message}`);
    }
  }

  const iconButtonStyle: CSSProperties = {
    background: "#F7FAFC",
    border: "1px solid #E1EDF5",
    borderRadius: "8px",
    padding: "4px 8px",
    color: MUTED,
    fontSize: "11px",
    cursor: "pointer",
    flexShrink: 0,
  };

  return (
    <div style={{
      ...CARD,
      borderRadius: "16px",
      padding: "14px 16px",
      opacity: deleting ? 0.5 : 1,
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: "13px", fontWeight: 700, color: INK, marginBottom: "4px" }}>
            {event.event_name}
          </p>
          {!editing && (
            <p style={{ fontSize: "11px", color: MUTED }}>
              {event.event_date ? `${dayLabel(toDateInput(event.event_date))} · ` : ""}
              Event {event.event_number} · Heat {event.heat} · Lane {event.lane}
            </p>
          )}
        </div>
        {!editing && (
          <div style={{ textAlign: "right", flexShrink: 0 }}>
            {event.seed_time && (
              <p style={{ fontSize: "13px", fontWeight: 600, color: INK }}>
                {event.seed_time}
              </p>
            )}
            {event.start_time && (
              <p style={{ fontSize: "11px", color: "#0369A1", fontWeight: 600, marginTop: "2px" }}>
                ~{event.start_time}
              </p>
            )}
          </div>
        )}
      </div>

      {editing ? (
        <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", gap: "8px" }}>
            <label style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontSize: "10px", color: MUTED, display: "block", marginBottom: "3px" }}>
                Heat
              </span>
              <input
                type="number"
                value={editHeat}
                onChange={(e) => setEditHeat(e.target.value)}
                style={{
                  width: "100%", background: "#F7FAFC",
                  border: "1px solid #DFEAF2", borderRadius: "8px",
                  padding: "6px 10px", color: INK, fontSize: "12px",
                  outline: "none", boxSizing: "border-box",
                }}
              />
            </label>
            <label style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontSize: "10px", color: MUTED, display: "block", marginBottom: "3px" }}>
                Lane
              </span>
              <input
                type="number"
                value={editLane}
                onChange={(e) => setEditLane(e.target.value)}
                style={{
                  width: "100%", background: "#F7FAFC",
                  border: "1px solid #DFEAF2", borderRadius: "8px",
                  padding: "6px 10px", color: INK, fontSize: "12px",
                  outline: "none", boxSizing: "border-box",
                }}
              />
            </label>
            <label style={{ flex: 1.4, minWidth: 0 }}>
              <span style={{ fontSize: "10px", color: MUTED, display: "block", marginBottom: "3px" }}>
                Seed time
              </span>
              <input
                type="text"
                placeholder="e.g. 1:23.45"
                value={editSeedTime}
                onChange={(e) => setEditSeedTime(e.target.value)}
                style={{
                  width: "100%", background: "#F7FAFC",
                  border: "1px solid #DFEAF2", borderRadius: "8px",
                  padding: "6px 10px", color: INK, fontSize: "12px",
                  outline: "none", boxSizing: "border-box",
                }}
              />
            </label>
          </div>

          <label style={{ display: "block" }}>
            <span style={{ fontSize: "10px", color: MUTED, display: "block", marginBottom: "3px" }}>
              Day of this race
            </span>
            <input
              type="date"
              value={editDay}
              onChange={(e) => setEditDay(e.target.value)}
              style={{
                width: "100%", background: "#F7FAFC",
                border: "1px solid #DFEAF2", borderRadius: "8px",
                padding: "6px 10px", color: INK, fontSize: "12px",
                outline: "none", boxSizing: "border-box",
              }}
            />
          </label>

          {editError && (
            <p style={{ fontSize: "11px", color: "#C0392B" }}>{editError}</p>
          )}

          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              onClick={saveEdit}
              disabled={editSaving}
              style={{
                flex: 1, background: ACCENT,
                border: "none", borderRadius: "8px",
                padding: "7px 10px", color: "#fff", fontSize: "12px", fontWeight: 600,
                cursor: editSaving ? "default" : "pointer",
              }}
            >
              {editSaving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              disabled={editSaving}
              style={{
                flex: 1, background: "#F7FAFC",
                border: "1px solid #E1EDF5", borderRadius: "8px",
                padding: "7px 10px", color: MUTED, fontSize: "12px",
                cursor: editSaving ? "default" : "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div style={{
          marginTop: "10px",
          paddingTop: "10px",
          borderTop: "1px solid #EEF3F8",
          display: "flex",
          alignItems: "center",
          gap: "8px",
        }}>
          <span style={{
            fontSize: "10px", color: "#B7C9D8",
            textTransform: "uppercase", letterSpacing: "0.06em",
            flexShrink: 0,
          }}>
            Warm up
          </span>
          <input
            type="text"
            placeholder="e.g. 8:15 AM"
            value={warmup}
            onChange={(e) => setWarmup(e.target.value)}
            onBlur={save}
            style={{
              flex: 1, background: "#F7FAFC",
              border: "1px solid #DFEAF2", borderRadius: "8px",
              padding: "6px 10px", color: INK, fontSize: "12px",
              outline: "none", boxSizing: "border-box", minWidth: 0,
            }}
          />
          {saving && (
            <span style={{ fontSize: "10px", color: "#B7C9D8", flexShrink: 0 }}>
              Saving…
            </span>
          )}
          <button type="button" onClick={startEdit} style={iconButtonStyle}>
            Edit
          </button>
          <button type="button" onClick={handleDelete} disabled={deleting} style={{ ...iconButtonStyle, color: "#C0392B", borderColor: "rgba(220,80,80,0.25)" }}>
            {deleting ? "…" : "Delete"}
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Swimmer group (collapsible) ───────────────────────────────────────────────

function SwimmerGroup({
  name,
  events,
  defaultOpen,
  defaultDay,
  onWarmupSaved,
  onDeleted,
  onUpdated,
}: {
  name: string;
  events: MeetEvent[];
  defaultOpen: boolean;
  defaultDay: string; // pre-filled date for "set day" (the meet's first day)
  onWarmupSaved: (eventId: string, value: string | null) => void;
  onDeleted: (eventId: string) => void;
  onUpdated: (eventId: string, updates: Partial<MeetEvent>) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [fuelPlanOpen, setFuelPlanOpen] = useState(false);

  // A meet can run over several days, and a start list only gives clock times
  // ("9:55 AM") — so events are split into days first (by event_date), and a
  // separate fuel plan is built for each day. Events with no day set yet are
  // kept together in their own group until a day is chosen for them.
  const days = useMemo(() => {
    const keys = new Set<string>();
    for (const e of events) keys.add(e.event_date ? toDateInput(e.event_date) : NO_DAY);
    return Array.from(keys).sort((a, b) => {
      if (a === NO_DAY) return 1;
      if (b === NO_DAY) return -1;
      return a.localeCompare(b);
    });
  }, [events]);

  const [selectedDay, setSelectedDay] = useState<string>("");
  const activeDay = days.includes(selectedDay) ? selectedDay : days[0] ?? NO_DAY;

  const eventsForDay = (day: string) =>
    events.filter((e) => (e.event_date ? toDateInput(e.event_date) : NO_DAY) === day);

  const dayTitle = (day: string, i: number) =>
    day === NO_DAY ? "Day not set" : `Day ${i + 1} · ${dayLabel(day)}`;

  // Chains this swimmer's events for the SELECTED day into one fueling
  // timeline, using the warm-up/race times already saved on each event.
  const fuelPlanItems = useMemo(
    () =>
      buildDayPlan(
        events
          .filter((e) => (e.event_date ? toDateInput(e.event_date) : NO_DAY) === activeDay)
          .map((e) => ({ name: e.event_name, warmup: e.warmup_time, start: e.start_time }))
      ),
    [events, activeDay]
  );

  // Races imported before days existed have no day. Start-list event numbers
  // run in series per session/day (e.g. 104, 112, 116 vs 204, 210), so split
  // the undated races into groups by that series. Each group gets its own
  // fuel plan and its own day picker, instead of one plan mashing them all.
  const undatedSeries = useMemo(() => {
    const map = new Map<number, MeetEvent[]>();
    for (const e of events) {
      if (e.event_date) continue;
      const series = Math.floor((e.event_number || 0) / 100);
      if (!map.has(series)) map.set(series, []);
      map.get(series)!.push(e);
    }
    return Array.from(map.entries())
      .sort((x, y) => x[0] - y[0])
      .map(([series, evs]) => {
        const nums = evs.map((e) => e.event_number).sort((m, n) => m - n);
        const shown = nums.slice(0, 6).join(", ") + (nums.length > 6 ? "…" : "");
        return {
          series,
          events: evs,
          label: `Races ${shown}`,
          items: buildDayPlan(
            evs.map((e) => ({ name: e.event_name, warmup: e.warmup_time, start: e.start_time }))
          ),
        };
      });
  }, [events]);

  // Chosen day for each undated group (starts on the meet's first day).
  const [seriesDays, setSeriesDays] = useState<Record<number, string>>({});
  const [savingSeries, setSavingSeries] = useState<number | null>(null);
  // Only one undated group is shown at a time (chips switch between them),
  // so the page stays short on a phone.
  const [activeSeries, setActiveSeries] = useState<number | null>(null);
  const [seriesError, setSeriesError] = useState<string | null>(null);

  async function applyDayToSeries(series: number, evs: MeetEvent[]) {
    const day = seriesDays[series] ?? defaultDay;
    if (!day || evs.length === 0) return;
    setSavingSeries(series);
    setSeriesError(null);
    const { error } = await supabase
      .from("meet_events")
      .update({ event_date: day })
      .in("id", evs.map((e) => e.id));
    setSavingSeries(null);
    if (error) {
      setSeriesError(error.message);
      return;
    }
    evs.forEach((e) => onUpdated(e.id, { event_date: day }));
    setSelectedDay(day);
  }

  return (
    <div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "12px 14px",
          ...CARD,
          borderRadius: "14px",
        }}
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            gap: "8px",
            background: "none",
            border: "none",
            padding: 0,
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ fontSize: "14px", fontWeight: 700, color: INK, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {name}
          </span>
          <span style={{
            fontSize: "10px", fontWeight: 700, color: "#0369A1",
            background: "#EAF6FE", borderRadius: "20px", padding: "2px 8px",
            flexShrink: 0,
          }}>
            {events.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setFuelPlanOpen((v) => !v)}
          style={{
            flexShrink: 0,
            background: fuelPlanOpen ? ACCENT : "rgba(22,138,232,0.12)",
            border: `1px solid ${fuelPlanOpen ? ACCENT : "rgba(22,138,232,0.25)"}`,
            color: fuelPlanOpen ? "#fff" : ACCENT,
            fontSize: "11.5px",
            fontWeight: 700,
            borderRadius: "10px",
            padding: "6px 10px",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          🍌 Day fuel plan
        </button>

        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          style={{ flexShrink: 0, background: "none", border: "none", cursor: "pointer", padding: "4px", display: "flex" }}
        >
          <svg
            width="16" height="16" viewBox="0 0 16 16" fill="none"
            style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s" }}
          >
            <path d="M4 6L8 10L12 6" stroke="#B7C9D8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>

      {fuelPlanOpen && (
        <div style={{
          marginTop: "8px",
          padding: "14px",
          ...CARD,
          borderRadius: "14px",
        }}>
          {/* One tab per race day, so days never get mixed into one timeline */}
          {days.length > 1 && (
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "12px" }}>
              {days.map((d, i) => {
                const active = d === activeDay;
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setSelectedDay(d)}
                    style={{
                      padding: "6px 12px", borderRadius: "999px", cursor: "pointer",
                      fontSize: "11.5px", fontWeight: 700,
                      background: active ? ACCENT : "#F7FAFC",
                      color: active ? "#fff" : MUTED,
                      border: active ? `1px solid ${ACCENT}` : "1px solid #E1EDF5",
                    }}
                  >
                    {dayTitle(d, i)}
                  </button>
                );
              })}
            </div>
          )}
          {days.length === 1 && activeDay !== NO_DAY && (
            <p style={{ fontSize: "11.5px", fontWeight: 700, color: INK, marginBottom: "10px" }}>
              {dayLabel(activeDay)}
            </p>
          )}

          {/* Races without a day yet: split into groups by event-number series,
              each with its own day picker and its own fuel plan */}
          {activeDay === NO_DAY ? (
            <>
              <p style={{ fontSize: "11.5px", color: "#92400E", margin: "0 0 10px", lineHeight: 1.4 }}>
                These races don&apos;t have a day yet.
                {undatedSeries.length > 1
                  ? " I've split them into groups by event number (races in the same series are usually on the same day). Pick the day for each group."
                  : " Pick the day they're on."}{" "}
                If a group is spread over different days, set each race with Edit.
              </p>
              {undatedSeries.length > 1 && (
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "12px" }}>
                  {undatedSeries.map((g, i) => {
                    const active =
                      (activeSeries !== null && undatedSeries.some((x) => x.series === activeSeries)
                        ? activeSeries
                        : undatedSeries[0].series) === g.series;
                    return (
                      <button
                        key={g.series}
                        type="button"
                        onClick={() => setActiveSeries(g.series)}
                        style={{
                          padding: "6px 12px", borderRadius: "999px", cursor: "pointer",
                          fontSize: "11.5px", fontWeight: 700,
                          background: active ? "#B45309" : "#FFF7E6",
                          color: active ? "#fff" : "#92400E",
                          border: active ? "1px solid #B45309" : "1px solid #FBDBA7",
                        }}
                      >
                        {`Group ${i + 1} · ${g.events.length} race${g.events.length === 1 ? "" : "s"}`}
                      </button>
                    );
                  })}
                </div>
              )}
              {undatedSeries
                .filter((g) =>
                  undatedSeries.length <= 1
                    ? true
                    : g.series ===
                      (activeSeries !== null && undatedSeries.some((x) => x.series === activeSeries)
                        ? activeSeries
                        : undatedSeries[0].series)
                )
                .map((g) => {
                const chosen = seriesDays[g.series] ?? defaultDay;
                const busy = savingSeries === g.series;
                return (
                  <div key={g.series} style={{ marginBottom: "16px" }}>
                    <div style={{
                      background: "#FFF7E6", border: "1px solid #FBDBA7", borderRadius: "12px",
                      padding: "10px 12px", marginBottom: "10px",
                    }}>
                      <p style={{ fontSize: "12px", fontWeight: 700, color: "#92400E", margin: "0 0 8px" }}>
                        {g.label}
                      </p>
                      <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                        <input
                          type="date"
                          value={chosen}
                          onChange={(e) =>
                            setSeriesDays((prev) => ({ ...prev, [g.series]: e.target.value }))
                          }
                          style={{
                            flex: 1, minWidth: 0, background: "#fff",
                            border: "1px solid #DFEAF2", borderRadius: "8px",
                            padding: "6px 10px", color: INK, fontSize: "12px",
                            outline: "none", boxSizing: "border-box",
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => applyDayToSeries(g.series, g.events)}
                          disabled={busy || !chosen}
                          style={{
                            flexShrink: 0, background: ACCENT, border: "none", borderRadius: "8px",
                            padding: "7px 12px", color: "#fff", fontSize: "12px", fontWeight: 600,
                            cursor: busy || !chosen ? "default" : "pointer",
                            opacity: busy || !chosen ? 0.6 : 1,
                          }}
                        >
                          {busy ? "Saving…" : "Set day"}
                        </button>
                      </div>
                    </div>
                    <FuelPlanTimeline items={g.items} />
                  </div>
                );
              })}
              {seriesError && (
                <p style={{ fontSize: "11px", color: "#C0392B", margin: "0 0 6px" }}>{seriesError}</p>
              )}
            </>
          ) : (
            <FuelPlanTimeline items={fuelPlanItems} />
          )}
        </div>
      )}

      {open && (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "8px", paddingLeft: "4px" }}>
          {days.map((d, i) => (
            <div key={d} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {(days.length > 1 || d === NO_DAY) && (
                <p style={{
                  fontSize: "10px", fontWeight: 700, letterSpacing: "0.08em",
                  textTransform: "uppercase", color: "rgba(255,255,255,0.55)",
                  margin: "4px 0 0",
                }}>
                  {dayTitle(d, i)}
                </p>
              )}
              {eventsForDay(d).map((ev) => (
                <EventCard
                  key={ev.id}
                  event={ev}
                  onWarmupSaved={onWarmupSaved}
                  onDeleted={onDeleted}
                  onUpdated={onUpdated}
                />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Swimmer picker (collapsible) ──────────────────────────────────────────────

function SwimmerPicker({
  swimmerGroups,
  selectedSwimmers,
  onToggle,
  onBulkToggle,
}: {
  swimmerGroups: { name: string; group_type: string | null }[];
  selectedSwimmers: string[];
  onToggle: (name: string) => void;
  onBulkToggle: (group: string[], select: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const primary = swimmerGroups.filter((s) => s.group_type === "primary").map((s) => s.name);
  const following = swimmerGroups.filter((s) => s.group_type !== "primary").map((s) => s.name);

  const Pill = ({ name }: { name: string }) => {
    const active = selectedSwimmers.includes(name);
    return (
      <button
        type="button"
        onClick={() => onToggle(name)}
        style={{
          padding: "7px 14px",
          borderRadius: "20px",
          border: active ? `1px solid ${ACCENT}` : "1px solid #E1EDF5",
          background: active ? "rgba(22,138,232,0.12)" : "#F7FAFC",
          color: active ? ACCENT : MUTED,
          fontSize: "12px",
          fontWeight: active ? 600 : 400,
          cursor: "pointer",
        }}
      >
        {active ? "✓ " : ""}{name}
      </button>
    );
  };

  const GroupHeader = ({ label, group }: { label: string; group: string[] }) => {
    const allSelected = group.every((n) => selectedSwimmers.includes(n));
    return (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
        <p style={{ fontSize: "10px", color: MUTED, textTransform: "uppercase", letterSpacing: "0.06em" }}>
          {label}
        </p>
        <button
          type="button"
          onClick={() => onBulkToggle(group, !allSelected)}
          style={{ fontSize: "11px", color: ACCENT, background: "none", border: "none", cursor: "pointer" }}
        >
          {allSelected ? "Clear" : "Select all"}
        </button>
      </div>
    );
  };

  return (
    <div className="rounded-2xl overflow-hidden" style={CARD}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between",
          padding: "12px 14px", background: "none", border: "none", cursor: "pointer",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
          <span style={{ fontSize: "13px", fontWeight: 700, color: INK, flexShrink: 0 }}>Swimmers</span>
          <span style={{
            fontSize: "12px", color: MUTED,
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          }}>
            {selectedSwimmers.length === 0
              ? "None selected"
              : selectedSwimmers.length <= 2
                ? selectedSwimmers.join(", ")
                : `${selectedSwimmers[0]} +${selectedSwimmers.length - 1} more`}
          </span>
        </span>
        <svg
          width="16" height="16" viewBox="0 0 16 16" fill="none"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)", transition: "transform 0.2s", flexShrink: 0 }}
        >
          <path d="M4 6L8 10L12 6" stroke="#B7C9D8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div style={{ padding: "0 14px 14px", display: "flex", flexDirection: "column", gap: "16px" }}>
          {primary.length > 0 && (
            <div>
              <GroupHeader label="My Swimmers" group={primary} />
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {primary.map((name) => <Pill key={name} name={name} />)}
              </div>
            </div>
          )}
          {following.length > 0 && (
            <div>
              <GroupHeader label="Following" group={following} />
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {following.map((name) => <Pill key={name} name={name} />)}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function UpcomingMeetDetailPage() {
  const router = useRouter();
  const params = useParams();
  const meetId = params.id as string;

  const [meet, setMeet] = useState<UpcomingMeet | null>(null);
  const [events, setEvents] = useState<MeetEvent[]>([]);
  const [swimmerNames, setSwimmerNames] = useState<string[]>([]);
  const [swimmerGroups, setSwimmerGroups] = useState<{ name: string; group_type: string | null }[]>([]);
  const [selectedSwimmers, setSelectedSwimmers] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // Which day the start list being imported is for. Start-list PDFs only show
  // clock times, so we ask, and stamp every event from that PDF with this day.
  const [uploadDate, setUploadDate] = useState("");
  const [debugData, setDebugData] = useState<{ swimmerNames: string[]; totalLines: number; rawTextSample: string; first80Lines: string[]; usedOcr: boolean; textLayerError: string | null; textLayerChars: number } | null>(null);
  const [debugSearchTerm, setDebugSearchTerm] = useState("");
  const [lastFile, setLastFile] = useState<File | null>(null);
  // Cache of the fully-extracted text from the last upload, so re-searching
  // within it (the debug "Find" box) is instant instead of re-running the
  // whole extraction - including a full OCR pass over every page - from
  // scratch on every search. Re-running OCR repeatedly is slow and heavy
  // enough on a phone that mobile Safari can kill and reload the tab
  // partway through, which looks like the app randomly "resetting."
  const [lastExtractedText, setLastExtractedText] = useState<string | null>(null);
  const [lastExtractedMeta, setLastExtractedMeta] = useState<{ usedOcr: boolean; textLayerError: string | null; textLayerChars: number } | null>(null);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  // How many races were just added from the official (central) start list.
  const [centralAdded, setCentralAdded] = useState(0);

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { router.replace("/login"); return; }

    // Load meet
    const { data: meetData } = await supabase
      .from("upcoming_meets")
      .select("*")
      .eq("id", meetId)
      .single();

    if (!meetData) { router.replace("/meets"); return; }
    setMeet(meetData as UpcomingMeet);
    setUploadDate((prev) => prev || toDateInput((meetData as UpcomingMeet).start_date));

    // Load this user's swimmers
    const { data: swimmers } = await supabase
      .from("swimmers")
      .select("name, group_type")
      .eq("user_id", session.user.id);
    const swimmerList = (swimmers ?? []) as { name: string; group_type: string | null }[];
    const names = swimmerList.map((s) => s.name);
    setSwimmerNames(names);
    setSwimmerGroups(swimmerList);
    // Default: only "primary" (My Swimmers) selected, not the whole Following list
    const primaryNames = swimmerList.filter((s) => s.group_type === "primary").map((s) => s.name);
    setSelectedSwimmers(primaryNames.length > 0 ? primaryNames : names);

    // Load saved events for this meet
    const { data: eventsData } = await supabase
      .from("meet_events")
      .select("*")
      .eq("meet_id", meetId)
      .order("event_number", { ascending: true });

    let loadedEvents = (eventsData ?? []) as MeetEvent[];

    // Pull in this parent's own swimmers from the official start list, if the
    // admin has uploaded one. Never allowed to break the page if it fails.
    try {
      const added = await syncCentralStartList(
        meetId,
        swimmerList.filter((s) => s.group_type === "primary").map((s) => s.name),
        loadedEvents
      );
      if (added > 0) {
        const { data: refreshed } = await supabase
          .from("meet_events")
          .select("*")
          .eq("meet_id", meetId)
          .order("event_number", { ascending: true });
        if (refreshed) loadedEvents = refreshed as MeetEvent[];
        setCentralAdded((prev) => prev + added);
      }
    } catch (err) {
      console.error("Central start list sync failed:", err);
    }

    // Only show events for this account's own "My Swimmer(s)" - never for
    // swimmers that are merely Followed, and never for other families' kids.
    // meet_events is a shared table written to by the central admin sync for
    // every matching family nationwide, so without this filter this page
    // would show every swimmer whose events landed in that table, follow or
    // not, family or not.
    const ownPrimaryNames = new Set(primaryNames);
    const ownEvents = loadedEvents.filter((e) => ownPrimaryNames.has(e.swimmer_name));

    setEvents(ownEvents);
    setLoading(false);
  }, [meetId, router]);

  useEffect(() => { void load(); }, [load]);

  function toggleSwimmer(name: string) {
    setSelectedSwimmers((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
    );
  }

  function bulkToggleSwimmers(group: string[], select: boolean) {
    setSelectedSwimmers((prev) =>
      select
        ? Array.from(new Set([...prev, ...group]))
        : prev.filter((n) => !group.includes(n))
    );
  }

  function handleWarmupSaved(eventId: string, value: string | null) {
    setEvents((prev) =>
      prev.map((e) => (e.id === eventId ? { ...e, warmup_time: value } : e))
    );
  }

  function handleEventDeleted(eventId: string) {
    const gone = events.find((e) => e.id === eventId);
    if (gone) rememberDismissed(meetId, gone.swimmer_name, gone.event_number);
    setEvents((prev) => prev.filter((e) => e.id !== eventId));
  }

  function handleEventUpdated(eventId: string, updates: Partial<MeetEvent>) {
    setEvents((prev) =>
      prev.map((e) => (e.id === eventId ? { ...e, ...updates } : e))
    );
  }

  function buildDebugInfo(
    text: string,
    extra: { usedOcr: boolean; textLayerError: string | null; textLayerChars: number }
  ) {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    let windowLines = lines.slice(0, 80);

    if (debugSearchTerm.trim()) {
      const idx = lines.findIndex((l) => l.toLowerCase().includes(debugSearchTerm.trim().toLowerCase()));
      if (idx !== -1) {
        const start = Math.max(0, idx - 15);
        const end = Math.min(lines.length, idx + 25);
        windowLines = lines.slice(start, end).map((l, i) => `[${start + i}] ${l}`);
      } else {
        windowLines = [`No line found containing "${debugSearchTerm}"`];
      }
    } else {
      windowLines = windowLines.map((l, i) => `[${i}] ${l}`);
    }

    return {
      swimmerNames: selectedSwimmers,
      totalLines: lines.length,
      rawTextSample: text.slice(0, 3000),
      first80Lines: windowLines,
      usedOcr: extra.usedOcr,
      textLayerError: extra.textLayerError,
      textLayerChars: extra.textLayerChars,
    };
  }

  async function runDebugSearch() {
    // Reuse the cached text from the last extraction instead of running
    // the whole (potentially slow, OCR-heavy) extraction again just to
    // search within it.
    if (lastExtractedText !== null && lastExtractedMeta !== null) {
      setDebugData(buildDebugInfo(lastExtractedText, lastExtractedMeta));
      return;
    }
    if (!lastFile) return;
    const { text, usedOcr, textLayerError, textLayerChars } = await extractStartListText(lastFile);
    setLastExtractedText(text);
    setLastExtractedMeta({ usedOcr, textLayerError, textLayerChars });
    setDebugData(buildDebugInfo(text, { usedOcr, textLayerError, textLayerChars }));
  }

  async function handlePDFUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !file.name.endsWith(".pdf")) return;

    if (selectedSwimmers.length === 0) {
      setUploadError("Select at least one swimmer to match events for.");
      return;
    }
    if (!uploadDate) {
      setUploadError("Pick which day this start list is for first.");
      return;
    }

    setUploading(true);
    setUploadError(null);
    setUploadStatus(null);
    setLastFile(file);

    try {
      // Runs entirely in the browser — text extraction first, and OCR (also
      // in-browser) only if the PDF turns out to have no real text layer.
      // Nothing is uploaded to a server for this step.
      const { text, usedOcr, textLayerError, textLayerChars } = await extractStartListText(file, (msg) => setUploadStatus(msg));

      setLastExtractedText(text);
      setLastExtractedMeta({ usedOcr, textLayerError, textLayerChars });
      setDebugData(buildDebugInfo(text, { usedOcr, textLayerError, textLayerChars }));

      const parsed: ParsedEvent[] = parsePDF(text, selectedSwimmers);

      if (parsed.length === 0) {
        setUploadError("No matching swimmers found in this PDF. Check the start list is for the right session.");
        setUploading(false);
        setUploadStatus(null);
        return;
      }

      // Upsert events — accumulates across multiple PDF uploads (different
      // days/sessions) instead of wiping previously imported events. Re-uploading
      // the same session's PDF just refreshes those specific events.
      // Note: warmup_time is deliberately NOT included here — it's a manually
      // entered field, and re-uploading a PDF must never wipe it out.
      const rows = parsed.map((ev) => ({
        meet_id: meetId,
        swimmer_name: ev.swimmerName,
        event_number: ev.eventNumber,
        event_name: ev.eventName,
        distance: ev.distance,
        stroke: ev.stroke,
        heat: ev.heat,
        lane: ev.lane,
        seed_time: ev.seedTime,
        start_time: ev.startTime,
        event_date: uploadDate,
      }));

      const { error } = await supabase
        .from("meet_events")
        .upsert(rows, { onConflict: "meet_id,swimmer_name,event_number" });
      if (error) throw new Error(error.message);

      await load();
    } catch (err) {
      // Full message + stack, not just Safari's truncated one-liner - this
      // is the only console you get on a phone with no Mac to plug into.
      const detail =
        err instanceof Error
          ? `${err.message}${err.stack ? "\n\n" + err.stack : ""}`
          : String(err);
      setUploadError(detail);
    }

    setUploading(false);
    setUploadStatus(null);
  }

  // ── Loading ─────────────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="shell">
        <div className="container-app space-y-4 pt-4">
          <style>{`@keyframes pulse { 0%,100%{opacity:0.5} 50%{opacity:1} }`}</style>
          <SkeletonCard /><SkeletonCard /><SkeletonCard />
        </div>
      </div>
    );
  }

  if (!meet) return null;

  // ── Render ──────────────────────────────────────────────────────────────────
  return (
    <div className="shell">
      <style>{`@keyframes pulse { 0%,100%{opacity:0.5} 50%{opacity:1} }`}</style>
      <div className="container-app space-y-4">

        {/* Back + Header */}
        <div className="pt-2">
          <button
            type="button"
            onClick={() => router.back()}
            style={{
              display: "flex", alignItems: "center", gap: "6px",
              background: "none", border: "none", cursor: "pointer",
              color: "rgba(255,255,255,0.65)", fontSize: "13px", padding: "0 0 8px",
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path d="M10 3L6 8L10 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Meets
          </button>
          <h1 style={{ fontSize: "24px", fontWeight: 700, color: "#fff", marginBottom: "4px" }}>
            {meet.name}
          </h1>
          <p style={{ fontSize: "13px", color: "rgba(255,255,255,0.55)" }}>
            {[formatDateRange(meet.start_date, meet.end_date), meet.location].filter(Boolean).join(" · ")}
          </p>
        </div>

        {/* Organiser notes + info pack link (only shown when the admin added notes) */}
        {(() => {
          const { text, links } = splitNotes(meet.notes);
          if (!text && links.length === 0) return null;
          return (
            <div style={{
              background: "rgba(255,255,255,0.94)", border: "1px solid rgba(255,255,255,0.88)",
              borderRadius: "18px", padding: "14px 16px",
              boxShadow: "0 10px 24px rgba(0,25,55,0.08)",
            }}>
              <p style={{ fontSize: "10px", fontWeight: 700, letterSpacing: "0.16em", textTransform: "uppercase", color: ACCENT, margin: "0 0 6px" }}>
                Meet info
              </p>
              {text && (
                <p style={{ fontSize: "12.5px", lineHeight: 1.5, color: "#0B2A54", margin: 0 }}>{text}</p>
              )}
              {links.length > 0 && (
                <a
                  href={links[0]}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: "block", textAlign: "center", marginTop: "10px",
                    padding: "11px 12px", borderRadius: "14px", fontSize: "13px", fontWeight: 700,
                    color: "#fff", background: ACCENT, textDecoration: "none",
                  }}
                >
                  Open info pack
                </a>
              )}
              <p style={{ fontSize: "10px", color: MUTED, margin: "8px 0 0" }}>
                Source: organiser's info pack. Dates and details can change, so check the pack.
              </p>
            </div>
          );
        })()}

        {/* Swimmer picker — collapsed by default to keep the page short */}
        {swimmerNames.length > 0 && (
          <SwimmerPicker
            swimmerGroups={swimmerGroups}
            selectedSwimmers={selectedSwimmers}
            onToggle={toggleSwimmer}
            onBulkToggle={bulkToggleSwimmers}
          />
        )}

        {centralAdded > 0 && (
          <div style={{
            background: "rgba(22,138,232,0.12)", border: "1px solid rgba(22,138,232,0.35)",
            borderRadius: "14px", padding: "10px 14px",
          }}>
            <p style={{ fontSize: "12.5px", fontWeight: 700, color: ACCENT, margin: 0 }}>
              {centralAdded} race{centralAdded === 1 ? "" : "s"} added from the official start list
            </p>
            <p style={{ fontSize: "10.5px", color: MUTED, margin: "2px 0 0" }}>
              Natrix found your swimmers in the start list, so there is nothing to upload.
            </p>
          </div>
        )}

        {/* PDF Upload */}
        <div>
          {/* Which day is this start list for? Each day's PDF gets its own day,
              so a multi-day meet doesn't get squashed into one. */}
          <div style={{
            display: "flex", alignItems: "center", gap: "10px",
            background: "rgba(255,255,255,0.9)", border: "1px solid #DFEAF2",
            borderRadius: "14px", padding: "10px 14px", marginBottom: "10px",
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <p style={{ fontSize: "12px", fontWeight: 700, color: INK, margin: 0 }}>
                Which day is this start list for?
              </p>
              <p style={{ fontSize: "10.5px", color: MUTED, margin: "2px 0 0" }}>
                Pick the day before you upload. Do one PDF per day.
              </p>
            </div>
            <input
              type="date"
              value={uploadDate}
              min={toDateInput(meet.start_date) || undefined}
              max={toDateInput(meet.end_date ?? meet.start_date) || undefined}
              onChange={(e) => setUploadDate(e.target.value)}
              style={{
                flexShrink: 0, background: "#F7FAFC",
                border: "1px solid #DFEAF2", borderRadius: "8px",
                padding: "6px 8px", color: INK, fontSize: "12px", outline: "none",
              }}
            />
          </div>
          <label
            htmlFor="pdf-upload"
            style={{
              display: "flex", flexDirection: "column", alignItems: "center",
              justifyContent: "center", gap: "8px",
              background: events.length > 0 ? "rgba(255,255,255,0.9)" : "rgba(22,138,232,0.12)",
              border: `1px dashed ${events.length > 0 ? "#DFEAF2" : "rgba(22,138,232,0.35)"}`,
              borderRadius: "16px", padding: "20px 16px",
              cursor: uploading ? "not-allowed" : "pointer",
              textAlign: "center",
            }}
          >
            {uploading ? (
              <>
                <div style={{ fontSize: "24px" }}>⏳</div>
                <p style={{ fontSize: "13px", color: MUTED }}>
                  {uploadStatus ?? "Reading PDF..."}
                </p>
              </>
            ) : events.length > 0 ? (
              <>
                <div style={{ fontSize: "20px" }}>📄</div>
                <p style={{ fontSize: "12px", color: MUTED }}>
                  Re-upload start list PDF
                </p>
              </>
            ) : (
              <>
                <div style={{ fontSize: "28px" }}>📋</div>
                <p style={{ fontSize: "14px", fontWeight: 600, color: ACCENT }}>
                  Import start list PDF
                </p>
                <p style={{ fontSize: "12px", color: MUTED }}>
                  Tap to upload your session start list
                </p>
              </>
            )}
          </label>
          <input
            id="pdf-upload"
            type="file"
            accept=".pdf"
            onChange={handlePDFUpload}
            disabled={uploading}
            style={{ display: "none" }}
          />
          {uploadError && (
            <pre style={{
              fontSize: "11px", color: "#C0392B", marginTop: "8px", textAlign: "left",
              whiteSpace: "pre-wrap", wordBreak: "break-word",
              background: "rgba(220,80,80,0.06)", border: "1px solid rgba(220,80,80,0.2)",
              borderRadius: "10px", padding: "10px", maxHeight: "200px", overflowY: "auto",
              fontFamily: "monospace",
            }}>
              {uploadError}
            </pre>
          )}
        </div>

        {/* Quick Fuel Planner — collapsed by default, useful even before a
            start list is uploaded */}
        <QuickFuelPlanner />

        {debugData && (
          <div style={{
            ...CARD,
            borderRadius: "16px",
            padding: "14px",
            fontFamily: "monospace",
            fontSize: "10px",
            color: MUTED,
            whiteSpace: "pre-wrap",
            maxHeight: "400px",
            overflowY: "auto",
          }}>
            <div style={{ display: "flex", gap: "6px", marginBottom: "10px" }}>
              <input
                type="text"
                placeholder="Search e.g. Mikaela or BREAK"
                value={debugSearchTerm}
                onChange={(e) => setDebugSearchTerm(e.target.value)}
                style={{
                  flex: 1, background: "#F7FAFC", border: "1px solid #DFEAF2",
                  borderRadius: "8px", padding: "6px 10px", color: INK, fontSize: "11px", outline: "none",
                }}
              />
              <button
                type="button"
                onClick={runDebugSearch}
                style={{ padding: "6px 12px", borderRadius: "8px", border: "none", background: ACCENT, color: "#fff", fontSize: "11px", cursor: "pointer" }}
              >
                Find
              </button>
            </div>
            <p style={{ color: debugData.usedOcr ? "#C0392B" : "#1F9D68", fontWeight: 700, marginBottom: "6px" }}>
              Source: {debugData.usedOcr ? "OCR (no usable text layer found)" : "Real PDF text layer"}
            </p>
            {debugData.usedOcr && (
              <p style={{ color: MUTED, marginBottom: "6px" }}>
                Text-layer attempt got {debugData.textLayerChars} character(s) before giving up.
              </p>
            )}
            {debugData.textLayerError && (
              <p style={{ color: "#C0392B", marginBottom: "6px" }}>
                Text-layer error: {debugData.textLayerError}
              </p>
            )}
            <p style={{ color: "#B45309", fontWeight: 700, marginBottom: "6px" }}>
              DEBUG — swimmer names in DB: {JSON.stringify(debugData.swimmerNames)}
            </p>
            <p style={{ color: "#B45309", fontWeight: 700, marginBottom: "6px" }}>
              Total lines extracted: {debugData.totalLines}
            </p>
            <p style={{ color: "#0369A1", fontWeight: 700, marginTop: "10px", marginBottom: "6px" }}>
              First 80 lines:
            </p>
            {debugData.first80Lines.map((line, i) => (
              <div key={i}>{i}: {line}</div>
            ))}
          </div>
        )}

        {/* Events list */}
        {events.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <p style={{ fontSize: "10px", color: "rgba(255,255,255,0.45)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
              {events.length} event{events.length !== 1 ? "s" : ""} across {new Set(events.map((e) => e.swimmer_name)).size} swimmer{new Set(events.map((e) => e.swimmer_name)).size !== 1 ? "s" : ""}
            </p>
            {(() => {
              const grouped = new Map<string, MeetEvent[]>();
              for (const ev of events) {
                const key = ev.swimmer_name || "Unknown";
                if (!grouped.has(key)) grouped.set(key, []);
                grouped.get(key)!.push(ev);
              }
              const names = Array.from(grouped.keys()).sort();
              return names.map((name, i) => (
                <SwimmerGroup
                  key={name}
                  name={name}
                  events={grouped.get(name)!}
                  defaultOpen={names.length === 1 || i === 0}
                  defaultDay={toDateInput(meet.start_date)}
                  onWarmupSaved={handleWarmupSaved}
                  onDeleted={handleEventDeleted}
                  onUpdated={handleEventUpdated}
                />
              ));
            })()}
          </div>
        ) : (
          !uploading && (
            <div style={{
              background: "rgba(255,255,255,0.85)",
              border: "1px solid rgba(255,255,255,0.7)",
              borderRadius: "16px", padding: "24px",
              textAlign: "center",
            }}>
              <p style={{ fontSize: "13px", color: MUTED }}>
                Events will appear here after PDF import
              </p>
            </div>
          )
        )}
      </div>
    </div>
  );
}
