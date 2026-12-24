import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { extractImports } from "../services/ast-parser.service";

async function withTempRepo(
  files: Record<string, string>,
  run: (repositoryPath: string) => Promise<void>,
) {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-ast-"));

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      await writeFile(path.join(repositoryPath, relativePath), content, "utf-8");
    }

    await run(repositoryPath);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
}

test("extracts ESM, dynamic import, require, and re-export specifiers", async () => {
  await withTempRepo(
    {
      "entry.ts": `
        import defaultExport from "./default";
        import { named, other as alias } from "./named";
        import * as namespaceImport from "./namespace";
        import "./side-effect";
        export { reexported } from "./reexport";
        export * from "./star";
        export * as starNamespace from "./star-ns";
        import type { TypeOnly } from "./type-only";
        const dynamic = import("./dynamic");
        const shared = require("./commonjs");
        const repeated = require("./commonjs");
        const template = require(\`./template\`);
        const computed = import(\`./dynamic-template\`);
      `,
    },
    async (repositoryPath) => {
      const imports = await extractImports(repositoryPath, "entry.ts");

      assert.deepEqual(imports.sort(), [
        "./commonjs",
        "./default",
        "./dynamic",
        "./named",
        "./namespace",
        "./reexport",
        "./side-effect",
        "./star",
        "./star-ns",
        "./type-only",
      ]);
    },
  );
});

test("parses TypeScript and TSX syntax with JSX", async () => {
  await withTempRepo(
    {
      "component.tsx": `
        import React from "react";
        import { helper } from "./helper";

        interface Props {
          name: string;
        }

        export function App({ name }: Props) {
          return (
            <button onClick={() => import("./lazy")}>
              {name}
              {helper()}
            </button>
          );
        }
      `,
    },
    async (repositoryPath) => {
      const imports = await extractImports(repositoryPath, "component.tsx");
      assert.deepEqual(imports.sort(), ["./helper", "./lazy", "react"]);
    },
  );
});

test("parses Flow syntax in JavaScript files", async () => {
  await withTempRepo(
    {
      "flow.js": `
        // @flow
        import type { Props } from "./types";
        import { value } from "./value";

        function identity(input: Props): Props {
          return input;
        }

        export const element = <div>{value}</div>;
      `,
    },
    async (repositoryPath) => {
      const imports = await extractImports(repositoryPath, "flow.js");
      assert.deepEqual(imports.sort(), ["./types", "./value"]);
    },
  );
});

test("parses TypeScript declaration files with ambient declarations", async () => {
  await withTempRepo(
    {
      "index.d.ts": `
        import { ColorName } from "./colors.js";

        export const Chalk: new (options?: { level?: number }) => ChalkInstance;
        export interface ChalkInstance {
          readonly level: number;
        }
        export { ColorName } from "./colors.js";
      `,
    },
    async (repositoryPath) => {
      const imports = await extractImports(repositoryPath, "index.d.ts");
      assert.deepEqual(imports, ["./colors.js"]);
    },
  );
});

test("returns an empty list for files without imports", async () => {
  await withTempRepo({ "plain.ts": "export const answer: number = 42;" }, async (repositoryPath) => {
    assert.deepEqual(await extractImports(repositoryPath, "plain.ts"), []);
  });
});

test("rejects malformed source files", async () => {
  await withTempRepo({ "broken.ts": "export const broken: = ;" }, async (repositoryPath) => {
    await assert.rejects(() => extractImports(repositoryPath, "broken.ts"));
  });
});
