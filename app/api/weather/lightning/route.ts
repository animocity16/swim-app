import { lightning, weatherJson, weatherUnavailable } from "@/lib/weather/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const data = await lightning();
    return weatherJson(data, data.upstreamError ? 15 : 45);
  } catch (err) {
    return weatherUnavailable(err);
  }
}
