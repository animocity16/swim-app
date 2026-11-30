// Checks an official radar picture and removes its colour-correction tags.
// Without this some phones (Safari in particular) may shift the colours slightly while
// reading them, which would break the exact colour match used to find rain.

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const COLOUR_TAGS = new Set(["gAMA", "cHRM", "iCCP", "sRGB"]);

export function cleanRadarPng(input: Uint8Array, size = 480): Uint8Array<ArrayBuffer> {
  if (input.length < 57 || SIGNATURE.some((b, i) => input[i] !== b)) throw new Error("Radar reply is not a PNG");
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const parts: Uint8Array[] = [input.subarray(0, 8)];
  let at = 8;
  let ended = false;
  while (at + 12 <= input.length && !ended) {
    const length = view.getUint32(at);
    const end = at + 12 + length;
    if (end > input.length) break;
    const type = String.fromCharCode(...input.subarray(at + 4, at + 8));
    if (type === "IHDR" && (view.getUint32(at + 8) !== size || view.getUint32(at + 12) !== size)) {
      throw new Error("Radar picture has an unexpected size");
    }
    if (!COLOUR_TAGS.has(type)) parts.push(input.subarray(at, end));
    ended = type === "IEND";
    at = end;
  }
  if (!ended) throw new Error("Radar picture is cut off");
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
