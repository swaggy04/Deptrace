import { describe, expect, it } from "vitest";
import { createELKGraph } from "../graph/layout/elkLayout";

describe("ELK graph layout", () => {
  it("returns empty nodes and edges for an empty view model", async () => {
    const result = await createELKGraph({
      analysisId: "empty",
      nodes: [],
      edges: [],
    });

    expect(result).toEqual({ nodes: [], edges: [] });
  });

  it("lays out connected nodes and marks isolated nodes", async () => {
    const result = await createELKGraph({
      analysisId: "simple",
      nodes: [
        { id: "src/entry.ts", label: "src/entry.ts" },
        { id: "src/helper.ts", label: "src/helper.ts" },
        { id: "src/orphan.ts", label: "src/orphan.ts" },
      ],
      edges: [{ id: "e1", source: "src/entry.ts", target: "src/helper.ts" }],
    });

    expect(result.nodes).toHaveLength(3);
    expect(result.edges).toHaveLength(1);

    const entry = result.nodes.find((node) => node.id === "src/entry.ts");
    const helper = result.nodes.find((node) => node.id === "src/helper.ts");
    const orphan = result.nodes.find((node) => node.id === "src/orphan.ts");

    expect(entry?.data.isolated).toBe(false);
    expect(helper?.data.isolated).toBe(false);
    expect(orphan?.data.isolated).toBe(true);
    expect(entry?.type).toBe("file");
    expect(typeof entry?.position.x).toBe("number");
    expect(typeof entry?.position.y).toBe("number");
  });

  it("keeps a self-loop cycle node visible as connected", async () => {
    const result = await createELKGraph({
      analysisId: "self-loop",
      nodes: [{ id: "src/self.ts", label: "src/self.ts" }],
      edges: [{ id: "e1", source: "src/self.ts", target: "src/self.ts" }],
    });

    expect(result.nodes).toHaveLength(1);
    expect(result.edges).toHaveLength(1);
    expect(result.nodes[0]?.data.isolated).toBe(false);
  });

  it("routes long and back edges without crossing other nodes", async () => {
    const result = await createELKGraph({
      analysisId: "routing",
      nodes: ["A", "B", "C", "D"].map((id) => ({ id, label: id })),
      edges: [
        { id: "e1", source: "A", target: "B" },
        { id: "e2", source: "B", target: "C" },
        { id: "e3", source: "A", target: "C" },
        { id: "e4", source: "C", target: "A" },
        { id: "e5", source: "D", target: "B" },
      ],
    });

    const nodeWidth = 280;
    const nodeHeight = 70;

    function segmentCrossesInterior(
      a: { x: number; y: number },
      b: { x: number; y: number },
      node: (typeof result.nodes)[number],
    ) {
      const minX = node.position.x + 1;
      const maxX = node.position.x + nodeWidth - 1;
      const minY = node.position.y + 1;
      const maxY = node.position.y + nodeHeight - 1;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      let t0 = 0;
      let t1 = 1;

      const clip = (p: number, q: number) => {
        if (p === 0) return q >= 0;
        const ratio = q / p;

        if (p < 0) {
          if (ratio > t1) return false;
          if (ratio > t0) t0 = ratio;
        } else {
          if (ratio < t0) return false;
          if (ratio < t1) t1 = ratio;
        }

        return true;
      };

      return (
        clip(-dx, a.x - minX) &&
        clip(dx, maxX - a.x) &&
        clip(-dy, a.y - minY) &&
        clip(dy, maxY - a.y)
      );
    }

    for (const edge of result.edges) {
      const points = (
        edge.data as { routePoints?: Array<{ x: number; y: number }> } | undefined
      )?.routePoints;

      expect(points?.length).toBeGreaterThanOrEqual(2);

      for (let index = 1; index < (points?.length ?? 0); index += 1) {
        const start = points?.[index - 1];
        const end = points?.[index];

        if (!start || !end) continue;

        for (const node of result.nodes) {
          expect(segmentCrossesInterior(start, end, node)).toBe(false);
        }
      }
    }
  });
});
