import { radarList, weatherJson, weatherUnavailable } from "@/lib/weather/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { value, failed } = await radarList();
    return weatherJson(
      {
        frames: value.frames.map(({ ts, time }) => ({ ts, time })),
        bounds: value.bounds,
        fetchedAt: value.fetchedAt,
        upstreamError: failed,
      },
      60
    );
  } catch (err) {
    return weatherUnavailable(err);
  }
}
