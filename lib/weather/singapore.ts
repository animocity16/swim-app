// A rough outline of Singapore, used to decide whether a phone's GPS position is local.
// Deliberately coarse (about 0.5-1 km), but it keeps Johor Bahru and Batam out.

const OUTLINE: [number, number][] = [
  [1.205, 103.62], [1.31, 103.605], [1.37, 103.625], [1.43, 103.66], [1.45, 103.71],
  [1.445, 103.74], [1.455, 103.769], [1.465, 103.79], [1.475, 103.82], [1.462, 103.85],
  [1.43, 103.89], [1.425, 103.92], [1.435, 103.955], [1.428, 103.995], [1.447, 104.04],
  [1.43, 104.095], [1.39, 104.095], [1.32, 104.045], [1.27, 103.96], [1.22, 103.86],
  [1.215, 103.82], [1.2, 103.75], [1.19, 103.65],
];

export function inSingapore(lat: number, lon: number): boolean {
  let inside = false;
  for (let i = 0, j = OUTLINE.length - 1; i < OUTLINE.length; j = i++) {
    const [aLat, aLon] = OUTLINE[i];
    const [bLat, bLon] = OUTLINE[j];
    if (aLat > lat !== bLat > lat && lon < ((bLon - aLon) * (lat - aLat)) / (bLat - aLat) + aLon) inside = !inside;
  }
  return inside;
}
