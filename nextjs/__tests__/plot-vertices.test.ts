import { describe, expect, it } from "vitest";
import { plotVertices } from "@/app/(main)/(protected)/my-plots/plotLocation";

describe("plotVertices", () => {
  it("numbers a polygon's corners without the closing point", () => {
    const g = { type: "Polygon", coordinates: [[[100, 13], [100.1, 13], [100.1, 13.1], [100, 13]]] };
    expect(plotVertices(g)).toEqual([
      { n: 1, lat: 13, lon: 100 },
      { n: 2, lat: 13, lon: 100.1 },
      { n: 3, lat: 13.1, lon: 100.1 },
    ]);
  });

  it("numbers every part of a MultiPolygon in sequence", () => {
    const ring = (x: number) => [[x, 0], [x + 1, 0], [x + 1, 1], [x, 0]];
    const g = { type: "MultiPolygon", coordinates: [[ring(0)], [ring(5)]] };
    expect(plotVertices(g).map((v) => [v.n, v.lon])).toEqual([[1, 0], [2, 1], [3, 1], [4, 5], [5, 6], [6, 6]]);
  });

  it("is empty for missing or non-polygon geometry", () => {
    expect(plotVertices(undefined)).toEqual([]);
    expect(plotVertices({ type: "Point", coordinates: [1, 2] })).toEqual([]);
  });
});
