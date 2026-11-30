// Runs the rain movement maths off the main thread so the page stays smooth.
import { estimateMotion, extrapolate, selfCheck, type Grid, type SelfCheck } from "@/lib/weather/nowcast";

export type NowcastRequest = { grids: Grid[]; leads: number[] }; // grids: past hour, oldest first
export type NowcastReply = { grids: Grid[] | null; check: SelfCheck | null };

self.onmessage = (event: MessageEvent<NowcastRequest>) => {
  const { grids, leads } = event.data;
  const motion = estimateMotion(grids.slice(-7));
  const reply: NowcastReply = motion
    ? { grids: extrapolate(grids[grids.length - 1], motion, leads), check: selfCheck(grids) }
    : { grids: null, check: null };
  // Hand the picture memory over instead of copying it.
  const buffers = (reply.grids ?? []).map((g) => g.data.buffer as ArrayBuffer);
  (self as unknown as Worker).postMessage(reply, buffers);
};
