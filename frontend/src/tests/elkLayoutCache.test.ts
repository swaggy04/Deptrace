import { beforeEach, describe, expect, it, vi } from "vitest";

const layoutMock = vi.hoisted(() => vi.fn());

vi.mock("elkjs/lib/elk.bundled.js", () => ({
  default: class {
    layout = layoutMock;
  },
}));

import { createELKGraph } from "../graph/layout/elkLayout";

function makeGraph(id: string) {
  return {
    analysisId: id,
    nodes: [
      { id: `${id}/a.ts`, label: "a.ts" },
      { id: `${id}/b.ts`, label: "b.ts" },
    ],
    edges: [{ id: "e1", source: `${id}/a.ts`, target: `${id}/b.ts` }],
  };
}

beforeEach(() => {
  layoutMock.mockReset();
  layoutMock.mockImplementation(async (graph: { children: Array<{ id: string }>; edges: Array<{ id: string }> }) => ({
    children: graph.children.map((child, index) => ({
      id: child.id,
      x: index * 320,
      y: 50,
    })),
    edges: graph.edges.map((edge, index) => ({
      id: edge.id,
      sections: [
        {
          startPoint: { x: 0, y: index },
          endPoint: { x: 10, y: index },
        },
      ],
    })),
  }));
});

describe("ELK layout cache", () => {
  it("reuses a cached layout for the same file topology", async () => {
    const first = await createELKGraph(makeGraph("same"));
    const second = await createELKGraph(makeGraph("same"));

    expect(layoutMock).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
  });

  it("returns independent copies so callers cannot corrupt the cache", async () => {
    const first = await createELKGraph(makeGraph("copies"));
    if (first.nodes[0]) {
      first.nodes[0].position.x = 9999;
    }

    const second = await createELKGraph(makeGraph("copies"));

    expect(second.nodes[0]?.position.x).not.toBe(9999);
    expect(layoutMock).toHaveBeenCalledTimes(1);
  });

  it("shares an in-flight layout for identical concurrent requests", async () => {
    await Promise.all([
      createELKGraph(makeGraph("concurrent")),
      createELKGraph(makeGraph("concurrent")),
    ]);

    expect(layoutMock).toHaveBeenCalledTimes(1);
  });

  it("recomputes when the file topology changes", async () => {
    const first = makeGraph("changed");
    const second = makeGraph("changed");
    second.edges.push({
      id: "e2",
      source: second.nodes[1].id,
      target: second.nodes[0].id,
    });

    await createELKGraph(first);
    await createELKGraph(second);

    expect(layoutMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the cache bounded for many different repositories", async () => {
    for (let index = 0; index < 6; index += 1) {
      await createELKGraph(makeGraph(`repo-${index}`));
    }

    expect(layoutMock).toHaveBeenCalledTimes(6);

    // The oldest entry was evicted, so it must be laid out again.
    await createELKGraph(makeGraph("repo-0"));
    expect(layoutMock).toHaveBeenCalledTimes(7);

    // The most recent entry is still cached.
    await createELKGraph(makeGraph("repo-5"));
    expect(layoutMock).toHaveBeenCalledTimes(7);
  });
});
