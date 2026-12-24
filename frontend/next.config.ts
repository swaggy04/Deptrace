import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allows isolated production builds (e.g. E2E on alternate ports) without
  // overwriting the local dev/production .next directory.
  distDir: process.env.NEXT_DIST_DIR || ".next",
};

export default nextConfig;
