import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { createModuleResolver } from "../services/module-resolver.service";

const resolverFixtureRoot = path.resolve("src/services/tests/resolver-fixture");

async function withTempRepo(
  files: Record<string, string>,
  run: (repositoryPath: string) => Promise<void>,
) {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-resolver-"));

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(repositoryPath, relativePath);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, content, "utf-8");
    }

    await run(repositoryPath);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
}

test("returns null for external packages, builtins, and invalid paths", async () => {
  const resolveModule = createModuleResolver(resolverFixtureRoot);

  assert.equal(await resolveModule("entry.ts", "lodash"), null);
  assert.equal(await resolveModule("entry.ts", "node:fs"), null);
  assert.equal(await resolveModule("entry.ts", "graphology"), null);
  assert.equal(await resolveModule("entry.ts", "/etc/passwd"), null);
  assert.equal(await resolveModule("entry.ts", "./missing/../still-missing"), null);
});

test("caches resolutions per directory without crossing directory boundaries", async () => {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-resolver-"));

  try {
    for (const relativePath of [
      "dirA/a1.ts",
      "dirA/a2.ts",
      "dirA/helper.ts",
      "dirB/b1.ts",
      "dirB/helper.ts",
    ]) {
      const absolutePath = path.join(repositoryPath, relativePath);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, "export {};\n", "utf-8");
    }

    const resolveModule = createModuleResolver(repositoryPath);

    assert.equal(await resolveModule("dirA/a1.ts", "./helper"), "dirA/helper.ts");
    assert.equal(await resolveModule("dirA/a2.ts", "./helper"), "dirA/helper.ts");
    assert.equal(await resolveModule("dirB/b1.ts", "./helper"), "dirB/helper.ts");
    assert.equal(await resolveModule("dirB/b1.ts", "./missing"), null);
    assert.equal(await resolveModule("dirA/a2.ts", "./missing"), null);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
  }
});

test("rejects tsconfig path aliases that escape the repository", async () => {
  const repositoryPath = await mkdtemp(path.join(tmpdir(), "deptrace-resolver-"));

  try {
    await writeFile(path.join(repositoryPath, "..", "outside-escape-fixture.ts"), "export {};\n", "utf-8");
    await writeFile(path.join(repositoryPath, "entry.ts"), "export {};\n", "utf-8");
    await writeFile(
      path.join(repositoryPath, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@outside": ["../outside-escape-fixture.ts"],
          },
        },
      }),
      "utf-8",
    );

    const resolveModule = createModuleResolver(repositoryPath);

    assert.equal(await resolveModule("entry.ts", "@outside"), null);
  } finally {
    await rm(repositoryPath, { recursive: true, force: true });
    await rm(path.join(repositoryPath, "..", "outside-escape-fixture.ts"), { force: true });
  }
});
