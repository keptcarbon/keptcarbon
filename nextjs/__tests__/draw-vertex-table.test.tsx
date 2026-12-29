import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DrawVertexTable } from "@/app/components/molecules/DrawVertexTable/DrawVertexTable";

describe("DrawVertexTable", () => {
  it("shows each node's lat/lon and commits an edit on Enter", async () => {
    const onChange = vi.fn();
    render(<DrawVertexTable vertices={[[101.5, 13.25]]} onChange={onChange} onAdd={vi.fn()} />);
    const [lat] = screen.getAllByLabelText("ละติจูด") as HTMLInputElement[];
    expect(lat.value).toBe("13.250000");
    await userEvent.clear(lat);
    await userEvent.type(lat, "13.3{Enter}");
    expect(onChange).toHaveBeenCalledWith(0, [101.5, 13.3]);
  });

  it("ignores an out-of-range value", async () => {
    const onChange = vi.fn();
    render(<DrawVertexTable vertices={[[101.5, 13.25]]} onChange={onChange} onAdd={vi.fn()} />);
    const [lat] = screen.getAllByLabelText("ละติจูด");
    await userEvent.clear(lat);
    await userEvent.type(lat, "95{Enter}");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("adds a node from a + row once both boxes are filled", async () => {
    const onAdd = vi.fn();
    render(<DrawVertexTable vertices={[[101.5, 13.25]]} onChange={vi.fn()} onAdd={onAdd} />);
    await userEvent.click(screen.getByTitle("เพิ่มจุด"));
    const lat = screen.getAllByLabelText("ละติจูด")[1];
    const lon = screen.getAllByLabelText("ลองจิจูด")[1];
    await userEvent.type(lat, "13.4{Enter}");
    expect(onAdd).not.toHaveBeenCalled();
    await userEvent.type(lon, "101.6{Enter}");
    expect(onAdd).toHaveBeenCalledWith([101.6, 13.4]);
  });
});

describe("DrawVertexTable delete", () => {
  it("does not move the next node onto a deleted one when focus leaves", async () => {
    const { useState } = await import("react");
    const verts: [number, number][] = Array.from({ length: 7 }, (_, i) => [100 + i, 10 + i]);
    let latest = verts;
    function Harness() {
      const [v, setV] = useState(verts);
      latest = v;
      return (
        <>
          <DrawVertexTable vertices={v}
            onChange={(i, nv) => setV((c) => c.map((x, k) => (k === i ? nv : x)))}
            onAdd={(nv) => setV((c) => [...c, nv])}
            onRemove={(i) => setV((c) => c.filter((_, k) => k !== i))} />
          <button type="button">บันทึก</button>
        </>
      );
    }
    render(<Harness />);
    await userEvent.click(screen.getAllByTitle("ลบจุดนี้")[4]); // node 5
    await userEvent.click(screen.getByText("บันทึก"));          // focus leaves the row
    expect(latest).toEqual([...verts.slice(0, 4), ...verts.slice(5)]);
    expect((screen.getAllByLabelText("ละติจูด")[4] as HTMLInputElement).value).toBe("15.000000");
  });
});
