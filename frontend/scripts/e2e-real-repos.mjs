/**
 * Deptrace real-browser E2E suite.
 *
 * Prerequisites (run from /frontend):
 *   - backend built: `npm run build` in /backend
 *   - frontend built: `npm run build` in /frontend
 *   - Google Chrome installed (or set CHROME_PATH)
 *
 * Usage:
 *   node scripts/e2e-real-repos.mjs [--out=../e2e-results.json]
 *                                   [--frontend-port=3000] [--backend-port=3001]
 *                                   [--frontend-dist=.next]
 *
 * Starts the real production backend and frontend, drives the UI in headless
 * Chrome via playwright-core, analyzes real public GitHub repositories, and
 * validates graph/cycle/search/directory/file-inspector behavior in the browser.
 *
 * The configured ports must be free. When using a non-default backend port,
 * build the frontend with NEXT_PUBLIC_API_URL set to that backend URL first
 * (the API base URL is inlined at build time). The backend is started with an
 * elevated MAX_ANALYSES_PER_WINDOW so the E2E suite itself is not rate limited;
 * the rate limiter is exercised separately by backend/scripts/load-test.mjs.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const scriptPath = fileURLToPath(import.meta.url);
const frontendDir = path.resolve(path.dirname(scriptPath), "..");
const repoRoot = path.resolve(frontendDir, "..");
const backendDir = path.join(repoRoot, "backend");
const artifactsDir = path.join(repoRoot, "artifacts", "e2e");

const DEFAULT_BACKEND_PORT = 3001;
const DEFAULT_FRONTEND_PORT = 3000;

const REPOSITORIES = [
  {
    slug: "chalk/chalk",
    category: "small JavaScript repository",
    expectedFiles: 20,
    expectedParsedFiles: 20,
    expectedCycles: 0,
    expectedEdges: 16,
    fileMode: "files",
    inspectFile: "source/index.js",
  },
  {
    slug: "hapijs/hapi",
    category: "medium repository with known circular dependency",
    expectedFiles: 57,
    expectedParsedFiles: 57,
    expectedCycles: 1,
    expectedEdges: 60,
    fileMode: "files",
    inspectFile: "lib/auth.js",
  },
  {
    slug: "immerjs/immer",
    category: "medium TypeScript repository with multiple cycles",
    expectedFiles: 62,
    expectedParsedFiles: 62,
    expectedCycles: 2,
    expectedEdges: 78,
    fileMode: "directories",
    inspectFile: "src/immer.ts",
  },
  {
    slug: "pmndrs/valtio",
    category: "TypeScript repository using tsconfig path aliases",
    // Upstream HEAD floats; these counts match the commit recorded in each run's result.
    expectedFiles: 126,
    expectedParsedFiles: 126,
    expectedCycles: 0,
    expectedEdges: 145,
    fileMode: "directories",
    inspectFile: "src/index.ts",
  },
  {
    slug: "vercel/swr",
    category: "large TSX repository with a 22-file circular dependency",
    expectedFiles: 266,
    expectedParsedFiles: 266,
    expectedCycles: 1,
    expectedEdges: 233,
    fileMode: "directories",
    inspectFile: "src/index/index.ts",
  },
  {
    slug: "fastify/fastify",
    category: "near-cap large repository (298/300 files)",
    expectedFiles: 298,
    expectedParsedFiles: 298,
    expectedCycles: 0,
    expectedEdges: 492,
    fileMode: "directories",
    inspectFile: "lib/route.js",
  },
];

function parseArgs(argv) {
  const args = {
    out: path.join(repoRoot, "e2e-results.json"),
    frontendPort: DEFAULT_FRONTEND_PORT,
    backendPort: DEFAULT_BACKEND_PORT,
    frontendDist: ".next",
  };
  for (const raw of argv) {
    const [key, value] = raw.replace(/^--/, "").split("=");
    if (key === "out") args.out = path.resolve(process.cwd(), value);
    else if (key === "frontend-port") args.frontendPort = positiveInt(value, key);
    else if (key === "backend-port") args.backendPort = positiveInt(value, key);
    else if (key === "frontend-dist") args.frontendDist = value;
    else throw new Error(`Unknown argument: ${raw}`);
  }
  return args;
}

function positiveInt(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return parsed;
}

function getCommit(slug) {
  try {
    const output = execFileSync("git", ["ls-remote", `https://github.com/${slug}`, "HEAD"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    return output.trim().split(/\s+/)[0] ?? null;
  } catch {
    return null;
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function canListenOnPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function waitForUrl(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`${label} returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for ${label} at ${url}: ${lastError?.message ?? "no response"}`);
}

function startProcess(command, args, options) {
  const child = spawn(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.getOutput = () => output;

  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;

  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 10_000,
      });
      return;
    } catch {
      // Fall through to child.kill().
    }
  }

  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      resolve();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const failures = [];
  const repoResults = [];
  let backendProcess = null;
  let frontendProcess = null;
  let browser = null;

  const backendUrl = `http://localhost:${args.backendPort}`;
  const frontendUrl = `http://localhost:${args.frontendPort}`;
  const frontendDistDir = path.join(frontendDir, args.frontendDist);

  const chromePath = findChrome();
  if (!chromePath) {
    throw new Error("Google Chrome not found. Set CHROME_PATH to a Chrome/Chromium executable.");
  }
  if (!existsSync(path.join(backendDir, "dist", "server.js"))) {
    throw new Error("Backend build missing. Run `npm run build` in backend first.");
  }
  if (!existsSync(path.join(frontendDistDir, "BUILD_ID"))) {
    throw new Error(`Frontend production build missing at ${frontendDistDir}. Run \`npm run build\` in frontend first.`);
  }
  if (!(await canListenOnPort(args.backendPort)) || !(await canListenOnPort(args.frontendPort))) {
    throw new Error(
      `Ports ${args.backendPort}/${args.frontendPort} must be free for the E2E suite. Stop any running dev servers first.`,
    );
  }

  await mkdir(artifactsDir, { recursive: true });

  try {
    backendProcess = startProcess(process.execPath, ["dist/server.js"], {
      cwd: backendDir,
      env: {
        ...process.env,
        PORT: String(args.backendPort),
        CORS_ORIGIN: frontendUrl,
        MAX_ANALYSES_PER_WINDOW: "1000",
        RATE_LIMIT_WINDOW_MS: "60000",
      },
    });

    const nextBin = path.join(frontendDir, "node_modules", "next", "dist", "bin", "next");
    frontendProcess = startProcess(process.execPath, [nextBin, "start", "-p", String(args.frontendPort)], {
      cwd: frontendDir,
      env: {
        ...process.env,
        NEXT_DIST_DIR: args.frontendDist,
      },
    });

    await Promise.all([
      waitForUrl(`${backendUrl}/health`, 20_000, "backend"),
      waitForUrl(frontendUrl, 40_000, "frontend"),
    ]);

    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--disable-gpu", "--no-sandbox"],
    });
    const browserVersion = browser.version();
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") {
        pageErrors.push(`console: ${message.text()}`);
      }
    });

    await page.goto(frontendUrl, { waitUntil: "networkidle" });

    for (const repo of REPOSITORIES) {
      const url = `https://github.com/${repo.slug}`;
      const safeSlug = repo.slug.replace("/", "__");
      const repoStart = Date.now();

      process.stderr.write(`[e2e] analyzing ${repo.slug} (${repo.category})...\n`);

      const result = {
        slug: repo.slug,
        url,
        category: repo.category,
        commit: getCommit(repo.slug),
        expected: {
          files: repo.expectedFiles,
          parsedFiles: repo.expectedParsedFiles,
          edges: repo.expectedEdges,
          cycles: repo.expectedCycles,
          fileMode: repo.fileMode,
          inspectFile: repo.inspectFile,
        },
        observed: null,
        assertions: {},
        screenshots: [],
        error: null,
      };

      try {
        const input = page.getByPlaceholder(/https:\/\/github\.com\/owner\/repository/);
        await input.fill(url);

        const clickStartedAt = Date.now();
        const responsePromise = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/analyze") &&
            response.request().method() === "POST",
          { timeout: 180_000 },
        );

        await page.getByRole("button", { name: "Analyze", exact: true }).click();
        await page.getByRole("button", { name: "Analyzing...", exact: true }).waitFor({
          state: "visible",
          timeout: 15_000,
        });

        const response = await responsePromise;
        const apiResponseMs = Date.now() - clickStartedAt;
        const body = await response.json();
        const responseReceivedAt = Date.now();

        await page.getByRole("button", { name: "Analyze", exact: true }).waitFor({
          state: "visible",
          timeout: 180_000,
        });

        if (!response.ok()) {
          throw new Error(
            `Analyze request failed (${response.status()}): ${body?.error?.message ?? JSON.stringify(body)}`,
          );
        }

        await page.getByText(`${body.stats.totalFiles} files mapped`, { exact: true }).waitFor({
          state: "visible",
          timeout: 30_000,
        });
        await page.waitForTimeout(600);
        const uiReadyMs = Date.now() - clickStartedAt;

        const renderedNodes = await page.locator(".react-flow__node").count();
        const renderedGroups = await page.locator(".react-flow__node-group").count();
        const bodyText = await page.locator("body").innerText();
        const bodyTextLower = bodyText.toLowerCase();

        result.observed = {
          status: response.status(),
          files: body.stats.totalFiles,
          parsedFiles: body.stats.parsedFiles,
          failedFiles: body.stats.failedFiles,
          externalImports: body.stats.externalImports,
          unresolvedImports: body.stats.unresolvedImports,
          nodes: body.nodes.length,
          edges: body.edges.length,
          cycles: body.cycles.length,
          cycleSizes: body.cycles.map((cycle) => cycle.length),
          analysisId: body.analysisId,
          apiResponseMs,
          uiReadyMs,
          responseToUiMs: Date.now() - responseReceivedAt,
          renderedNodes,
          renderedGroups,
          totalE2eMs: Date.now() - repoStart,
        };

        result.assertions.files = body.stats.totalFiles === repo.expectedFiles;
        result.assertions.parsedFiles = body.stats.parsedFiles === repo.expectedParsedFiles;
        result.assertions.noFailedFiles = body.stats.failedFiles === 0;
        result.assertions.edges = body.edges.length === repo.expectedEdges;
        result.assertions.cycles = body.cycles.length === repo.expectedCycles;
        result.assertions.projectSummaryVisible = bodyTextLower.includes("project summary");
        result.assertions.canvasRendered = renderedNodes > 0;
        result.assertions.filesMappedBanner = bodyText.includes(
          `${body.stats.totalFiles} files mapped`,
        );

        // Directory overview / drill-down behavior for >60-file repositories.
        if (repo.fileMode === "directories") {
          const directoriesSearch = page.getByPlaceholder("Find a folder... (/)");
          result.assertions.directoryModeDefault = await directoriesSearch.isVisible();
          result.assertions.directoryGroupsRendered = renderedGroups > 0;

          if (renderedGroups > 0) {
            try {
              await page.locator(".react-flow__node-group").first().click({ timeout: 10_000 });
              await page.getByText("Looking inside one folder", { exact: true }).waitFor({
                state: "visible",
                timeout: 10_000,
              });
              result.assertions.directoryDrilldown = true;
              const drillScreenshot = path.join(artifactsDir, `${safeSlug}-directory-drilldown.png`);
              await page.screenshot({ path: drillScreenshot });
              result.screenshots.push(path.relative(repoRoot, drillScreenshot).replace(/\\/g, "/"));
              await page.getByRole("button", { name: "Clear", exact: true }).click();
              await page.getByText("Looking inside one folder", { exact: true }).waitFor({
                state: "hidden",
                timeout: 10_000,
              });
            } catch (error) {
              result.assertions.directoryDrilldown = false;
              result.assertions.directoryDrilldownError = error.message;
            }
          }
        }

        // Cycle selector + focus toggle for repositories with known cycles.
        if (body.cycles.length > 0) {
          const selector = page.getByLabel("Select circular dependency group");
          const optionTexts = await selector.locator("option").allTextContents();
          result.observed.cycleOptions = optionTexts;
          await selector.selectOption("0");
          await page.getByRole("button", { name: "Showing cycle", exact: true }).waitFor({
            state: "visible",
            timeout: 10_000,
          });
          result.assertions.cycleFocus = true;
          const cycleScreenshot = path.join(artifactsDir, `${safeSlug}-cycle.png`);
          await page.screenshot({ path: cycleScreenshot });
          result.screenshots.push(path.relative(repoRoot, cycleScreenshot).replace(/\\/g, "/"));

          await page.getByRole("button", { name: "Showing cycle", exact: true }).click();
          await page.getByRole("button", { name: "Focus this cycle", exact: true }).waitFor({
            state: "visible",
            timeout: 10_000,
          });
          result.assertions.cycleFocusToggleOff = true;
        }

        // Switch to file view, validate search empty-state, then inspect a file.
        if (repo.fileMode === "directories") {
          await page.getByRole("button", { name: "Files", exact: true }).click();
          await page.getByPlaceholder("Find a file... (/)").waitFor({
            state: "visible",
            timeout: 10_000,
          });
        }

        const searchInput = page.getByPlaceholder("Find a file... (/)");
        await searchInput.waitFor({ state: "visible", timeout: 15_000 });

        if (repo.slug === "chalk/chalk") {
          await searchInput.fill("zzzz-no-such-file-4242");
          await page.getByText("No matches found", { exact: true }).waitFor({
            state: "visible",
            timeout: 10_000,
          });
          result.assertions.searchEmptyState = true;
          await searchInput.fill("");
        }

        const inspectorStartedAt = Date.now();
        await searchInput.fill(repo.inspectFile);
        const dropdownButton = page
          .locator("button")
          .filter({ hasText: new RegExp(escapeRegex(repo.inspectFile)) })
          .first();
        await dropdownButton.waitFor({ state: "visible", timeout: 15_000 });
        await dropdownButton.click();

        const inspector = page.locator("aside");
        await inspector.getByText("File inspector", { exact: true }).waitFor({
          state: "visible",
          timeout: 15_000,
        });
        // The path appears both as the file heading and in the folder
        // breadcrumb, so scope to the first exact match.
        await inspector.getByText(repo.inspectFile, { exact: true }).first().waitFor({
          state: "visible",
          timeout: 15_000,
        });
        await page
          .getByText("Reading how this file connects...", { exact: true })
          .waitFor({ state: "hidden", timeout: 15_000 })
          .catch(() => undefined);
        await inspector.getByText("Dependencies", { exact: true }).waitFor({
          state: "visible",
          timeout: 15_000,
        });

        const inspectorText = await inspector.innerText();
        const inspectorTextLower = inspectorText.toLowerCase();
        const inspectorMs = Date.now() - inspectorStartedAt;
        result.observed.inspector = {
          file: repo.inspectFile,
          loadMs: inspectorMs,
          dependenciesLabel: inspectorTextLower.includes("dependencies"),
          dependentsLabel: inspectorTextLower.includes("dependents"),
          impactLabel: inspectorTextLower.includes("impact"),
          relatedLinks: await inspector.locator("button[title^='Open ']").count(),
          excerpt: inspectorText.slice(0, 500),
        };
        result.assertions.inspectorOpened =
          inspectorTextLower.includes("uses") &&
          inspectorTextLower.includes("used by") &&
          inspectorTextLower.includes("dependencies") &&
          inspectorTextLower.includes("dependents") &&
          inspectorTextLower.includes("impact");

        // Close inspector before screenshot of full graph.
        await page.getByRole("button", { name: "Close inspector" }).click().catch(() => undefined);

        const graphScreenshot = path.join(artifactsDir, `${safeSlug}.png`);
        await page.screenshot({ path: graphScreenshot });
        result.screenshots.push(path.relative(repoRoot, graphScreenshot).replace(/\\/g, "/"));

        for (const [key, value] of Object.entries(result.assertions)) {
          if (value === false) {
            failures.push(`${repo.slug}: assertion failed: ${key}`);
          }
        }
      } catch (error) {
        result.error = error.message;
        failures.push(`${repo.slug}: ${error.message}`);
        try {
          const failureShot = path.join(artifactsDir, `${safeSlug}-failure.png`);
          await page.screenshot({ path: failureShot });
          result.screenshots.push(path.relative(repoRoot, failureShot).replace(/\\/g, "/"));
        } catch {
          // ignore screenshot failure
        }
      }

      repoResults.push(result);
      process.stderr.write(
        `[e2e] ${repo.slug}: ${result.error ? `ERROR ${result.error}` : `files=${result.observed.files}, cycles=${result.observed.cycles}, API=${result.observed.apiResponseMs}ms, UI=${result.observed.uiReadyMs}ms`}\n`,
      );
    }

    // UI error handling scenario. The deliberate 400 response produces one
    // expected browser console error; only ignore that one message, never all
    // "Failed to load resource" errors (they can hide real broken assets/APIs).
    const errorsBeforeInvalidUrl = pageErrors.length;
    let errorScenario = null;
    try {
      const input = page.getByPlaceholder(/https:\/\/github\.com\/owner\/repository/);
      await input.fill("https://gitlab.com/example/invalid");
      await page.getByRole("button", { name: "Analyze", exact: true }).click();
      const errorBanner = page.getByText("Only public GitHub repositories are supported", {
        exact: true,
      });
      await errorBanner.waitFor({ state: "visible", timeout: 15_000 });
      await page.getByRole("button", { name: "Dismiss error" }).click();
      await errorBanner.waitFor({ state: "hidden", timeout: 10_000 });
      errorScenario = {
        message: "Only public GitHub repositories are supported",
        shown: true,
        dismissed: true,
        assertion: true,
      };
    } catch (error) {
      errorScenario = { shown: false, dismissed: false, assertion: false, error: error.message };
      failures.push(`ui-error-scenario: ${error.message}`);
    }

    const expectedInvalidUrlError =
      "console: Failed to load resource: the server responded with a status of 400 (Bad Request)";
    let expectedErrorSeen = false;
    const scenarioErrors = pageErrors.slice(errorsBeforeInvalidUrl).filter((message) => {
      if (message.includes("favicon")) return false;
      if (!expectedErrorSeen && message === expectedInvalidUrlError) {
        expectedErrorSeen = true;
        return false;
      }
      return true;
    });
    const cleanPageErrors = [
      ...pageErrors.slice(0, errorsBeforeInvalidUrl).filter((message) => !message.includes("favicon")),
      ...scenarioErrors,
    ];
    if (cleanPageErrors.length > 0) {
      failures.push(`browser page errors: ${cleanPageErrors.join(" | ")}`);
    }

    const durationMs = Date.now() - startedAt.getTime();
    const success = failures.length === 0;

    const output = {
      meta: {
        startedAt: startedAt.toISOString(),
        durationMs,
        frontendUrl,
        backendUrl,
        browser: `Chrome ${browserVersion} (playwright-core, headless, ${chromePath})`,
        backendConfig: {
          MAX_ANALYSES_PER_WINDOW: 1000,
          RATE_LIMIT_WINDOW_MS: 60000,
          note: "Elevated only for the E2E suite; rate limiter is load-tested separately.",
        },
        repoCommit: safeGitHead(),
        repositories: REPOSITORIES.map((repo) => `https://github.com/${repo.slug}`),
      },
      browser: {
        version: browserVersion,
        executablePath: chromePath,
        headless: true,
        viewport: "1440x1000",
      },
      repositories: repoResults,
      errorScenario,
      pageErrors,
      failures,
      durationMs,
      success,
    };

    await mkdir(path.dirname(args.out), { recursive: true });
    await writeFile(args.out, `${JSON.stringify(output, null, 2)}\n`, "utf-8");
    process.stderr.write(`[e2e] wrote ${args.out}; failures=${failures.length}\n`);

    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    await stopProcess(frontendProcess);
    await stopProcess(backendProcess);
  }
}

function safeGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
