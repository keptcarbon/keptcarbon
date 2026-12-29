import { describe, expect, it } from "vitest";
import { boundaryProblem, editableRing } from "@/app/(main)/(protected)/my-plots/PlotBoundaryEditor";

const sq: [number, number][] = [[101, 13], [101.001, 13], [101.001, 13.001], [101, 13.001]];

describe("editableRing", () => {
  it("returns a single-ring polygon's corners without the closing point", () => {
    expect(editableRing({ type: "Polygon", coordinates: [[...sq, sq[0]]] })).toEqual(sq);
  });
  it("is null for a MultiPolygon or a polygon with a hole", () => {
    expect(editableRing({ type: "MultiPolygon", coordinates: [[[...sq, sq[0]]]] })).toBeNull();
    expect(editableRing({ type: "Polygon", coordinates: [[...sq, sq[0]], [...sq, sq[0]]] })).toBeNull();
  });
});

describe("boundaryProblem", () => {
  it("accepts a small square", () => expect(boundaryProblem(sq)).toBeNull());
  it("needs 3 distinct points", () => expect(boundaryProblem(sq.slice(0, 2))).toMatch(/3 จุด/));
  it("refuses crossing edges", () => expect(boundaryProblem([sq[0], sq[2], sq[1], sq[3]])).toMatch(/ตัดกันเอง/));
  it("refuses more than 500 rai", () =>
    expect(boundaryProblem([[101, 13], [101.1, 13], [101.1, 13.1], [101, 13.1]])).toMatch(/เกินกำหนด/));
});
