import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitHubUrl } from "../utils/github-url";
import {
  ApplicationError,
  isApplicationError,
  throwIfAborted,
} from "../utils/application-error";
import {
  cloneRepository,
  isCloneTimeoutError,
} from "../services/repository.service";
import { classifyImport } from "../utils/import-classifier";

test("accepts valid GitHub URL variants", () => {
  assert.deepEqual(parseGitHubUrl("https://github.com/facebook/react/"), {
    owner: "facebook",
    repo: "react",
  });

  assert.deepEqual(parseGitHubUrl("https://github.com/owner/repo.git"), {
    owner: "owner",
    repo: "repo.git",
  });
});

test("rejects malformed and non-GitHub repository URLs", () => {
  const invalidUrls = [
    "not-a-url",
    "http://github.com/owner/repo",
    "https://gitlab.com/owner/repo",
    "https://github.com/owner",
    "https://github.com/owner/repo/issues",
    "https://github.com/owner/repo?tab=readme-ov-file",
    "https://github.com/owner/repo#readme",
    "https://user:secret@github.com/owner/repo",
    "https://github.com/owner/..",
    "https://github.com/",
  ];

  for (const url of invalidUrls) {
    assert.throws(
      () => parseGitHubUrl(url),
      (error: unknown) =>
        isApplicationError(error) &&
        error.code === "INVALID_REPOSITORY_URL" &&
        error.statusCode === 400,
      `Expected ${url} to be rejected`,
    );
  }
});

test("throwIfAborted is a no-op for live signals and rethrows abort reasons", () => {
  const controller = new AbortController();

  assert.doesNotThrow(() => throwIfAborted(controller.signal));

  const reason = new ApplicationError(
    "ANALYSIS_CANCELLED",
    499,
    "cancelled by test",
  );

  controller.abort(reason);

  assert.throws(
    () => throwIfAborted(controller.signal),
    (error: unknown) => error === reason,
  );
});

test("classifies relative, package, and builtin imports", () => {
  assert.equal(classifyImport("./a"), "relative");
  assert.equal(classifyImport("../a"), "relative");
  assert.equal(classifyImport("node:fs"), "builtin");
  assert.equal(classifyImport("fs"), "builtin");
  assert.equal(classifyImport("express"), "package");
  assert.equal(classifyImport("@scope/pkg"), "package");
});

test("recognizes execFile timeout error shapes", () => {
  assert.equal(isCloneTimeoutError({ killed: true, code: null }), true);
  assert.equal(isCloneTimeoutError({ code: "ETIMEDOUT" }), true);
  assert.equal(isCloneTimeoutError({ killed: false, code: "ENOENT" }), false);
  assert.equal(isCloneTimeoutError(new Error("failed")), false);
  assert.equal(isCloneTimeoutError(null), false);
  assert.equal(isCloneTimeoutError(undefined), false);
});

test("cloneRepository rejects invalid URLs and aborted signals before cloning", async () => {
  await assert.rejects(
    () => cloneRepository("https://gitlab.com/owner/repo"),
    (error: unknown) =>
      isApplicationError(error) &&
      error.code === "INVALID_REPOSITORY_URL" &&
      error.statusCode === 400,
  );

  const controller = new AbortController();
  const reason = new ApplicationError(
    "ANALYSIS_CANCELLED",
    499,
    "cancelled by test",
  );
  controller.abort(reason);

  await assert.rejects(
    () => cloneRepository("https://github.com/owner/repo", controller.signal),
    (error: unknown) => error === reason,
  );
});
