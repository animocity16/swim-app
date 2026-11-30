// Pool locations. Every entry was checked on 29 Nov 2026: public pools start from
// Sport Singapore's open data (data.gov.sg, "SportSG Sport Facilities"); the club,
// school and OCBC pins come from OpenStreetMap (ODbL). Each pin was compared with
// the pools or swimming complex mapped there.
// Left out because ActiveSG says they are shut: Kallang Basin (closed for good,
// 1 Sep 2025) and Toa Payoh (redevelopment until about 2030).
// Listing a pool says nothing about whether it is open today.

export type Pool = { id: string; name: string; lat: number; lon: number };

export const POOLS: Pool[] = [
  { id: "ocbc", name: "OCBC Aquatic Centre", lat: 1.30536, lon: 103.87278 },
  { id: "sports-school", name: "Singapore Sports School", lat: 1.4284, lon: 103.79077 },
  { id: "chinese-swim", name: "Chinese Swimming Club", lat: 1.29987, lon: 103.90068 },
  { id: "sg-swim", name: "Singapore Swimming Club", lat: 1.29687, lon: 103.88142 },
  { id: "amk", name: "Ang Mo Kio Swimming Complex", lat: 1.3633, lon: 103.84967 },
  { id: "bishan", name: "Bishan Sport Centre", lat: 1.35528, lon: 103.85092 },
  { id: "bukit-batok", name: "Bukit Batok Swimming Complex", lat: 1.34433, lon: 103.74795 },
  { id: "bukit-canberra", name: "Bukit Canberra Sport Centre", lat: 1.44826, lon: 103.82276 },
  { id: "cck", name: "Choa Chu Kang Sport Centre", lat: 1.39067, lon: 103.74792 },
  { id: "clementi", name: "Clementi Sport Centre", lat: 1.31101, lon: 103.76486 },
  { id: "delta", name: "Delta Sport Centre", lat: 1.28918, lon: 103.81999 },
  { id: "geylang-east", name: "Geylang East Swimming Complex", lat: 1.32098, lon: 103.88765 },
  { id: "bedok", name: "Heartbeat@Bedok", lat: 1.32698, lon: 103.93162 },
  { id: "hougang", name: "Hougang Sport Centre", lat: 1.37057, lon: 103.88807 },
  { id: "jalan-besar", name: "Jalan Besar Sport Centre", lat: 1.31085, lon: 103.85996 },
  { id: "jurong-east", name: "Jurong East Sport Centre", lat: 1.34622, lon: 103.72884 },
  { id: "jurong-lake", name: "Jurong Lake Gardens Pool", lat: 1.33051, lon: 103.72564 },
  { id: "jurong-west", name: "Jurong West Sport Centre", lat: 1.33842, lon: 103.69377 },
  { id: "katong", name: "Katong Swimming Complex", lat: 1.30211, lon: 103.88608 },
  { id: "pasir-ris", name: "Pasir Ris Sport Centre", lat: 1.37445, lon: 103.95182 },
  { id: "queenstown", name: "Queenstown Sport Centre", lat: 1.2968, lon: 103.80239 },
  { id: "sengkang", name: "Sengkang Sport Centre", lat: 1.39547, lon: 103.88578 },
  { id: "senja", name: "Senja-Cashew Sport Centre", lat: 1.38159, lon: 103.76466 },
  { id: "serangoon", name: "Serangoon Sport Centre", lat: 1.35704, lon: 103.87459 },
  { id: "tampines", name: "Our Tampines Hub", lat: 1.3535, lon: 103.93968 },
  { id: "woodlands", name: "Woodlands Sport Centre", lat: 1.43482, lon: 103.77914 },
  { id: "yio-chu-kang", name: "Yio Chu Kang Sport Centre", lat: 1.38227, lon: 103.84577 },
  { id: "yishun", name: "Yishun Swimming Complex", lat: 1.42406, lon: 103.83369 },
];
