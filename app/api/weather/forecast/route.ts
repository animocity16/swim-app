import { forecast, weatherJson, weatherUnavailable } from "@/lib/weather/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const data = await forecast();
    if (!data.twoHour && !data.day) throw new Error("Both forecasts failed");
    return weatherJson(data, data.upstreamError ? 30 : 300);
  } catch (err) {
    return weatherUnavailable(err);
  }
}
