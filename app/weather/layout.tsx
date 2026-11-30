import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Natrix — Weather & Lightning",
  description: "Singapore rain radar, lightning and short-range rain outlook for swim families.",
};

export default function WeatherLayout({ children }: { children: React.ReactNode }) {
  return children;
}
