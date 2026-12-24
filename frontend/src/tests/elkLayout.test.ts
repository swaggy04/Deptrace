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
});
