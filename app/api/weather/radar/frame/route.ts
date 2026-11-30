// Passes one official radar picture through our own domain.
// Needed because the phone has to read the pixels to work out rain movement,
// and so the picture is downloaded from NEA once, not once per visitor.

import { cleanRadarPng } from "@/lib/weather/png";
import { radarList, weatherUnavailable } from "@/lib/weather/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const ts = new URL(request.url).searchParams.get("ts") ?? "";
  if (!/^\d{12}$/.test(ts)) return new Response("Bad request", { status: 400 });
  try {
    const { value } = await radarList();
    const frame = value.frames.find((f) => f.ts === ts);
    if (!frame) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    const image = await fetch(frame.url, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (!image.ok) throw new Error(`Radar image ${image.status}`);
    const png = cleanRadarPng(new Uint8Array(await image.arrayBuffer()));
    return new Response(png, {
      headers: {
        "Content-Type": "image/png",
        // A radar picture for a given minute never changes.
        "Cache-Control": "public, max-age=86400, s-maxage=86400, immutable",
      },
    });
  } catch (err) {
    return weatherUnavailable(err);
  }
}
