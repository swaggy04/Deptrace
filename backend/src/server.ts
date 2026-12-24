import { createApp } from "./app";
import { runtimeConfig } from "./config/runtime-config";

const app = createApp();

const server = app.listen(runtimeConfig.port, () => {
  console.log(
    `Deptrace backend running on http://localhost:${runtimeConfig.port}`,
  );
});

server.requestTimeout = runtimeConfig.analysisTimeoutMs + 10_000;
server.keepAliveTimeout = 5_000;

const shutdown = (signal: string) => {
  console.log(`${signal} received. Closing the backend server.`);

  server.close((error) => {
    if (error) {
      console.error("Backend shutdown failed:", error);
      process.exitCode = 1;
      return;
    }

    console.log("Backend server closed.");
  });
};

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
