import { defineConfig } from "@playwright/test";
if (
  process.env.E2E_PORT !== "8159" ||
  process.env.E2E_DB !== "constructhub_dev_a4"
)
  throw new Error("Social E2E requires a4 port and database");
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 60000,
  expect: { timeout: 15_000 }, // the dev server cold-compiles the suite's chunks on first visit
  use: {
    baseURL: "http://127.0.0.1:8159",
    headless: true,
    viewport: { width: 1440, height: 1000 },
  },
  reporter: "list",
  projects: [
    // The 8159 dev server runs WITHOUT DEV_AUTH_BYPASS_USER1 (real sign-up and sign-in are part of what
    // this lane tests), so the mocked suite signs in as the seeded dev account once (setup) and reuses
    // the cookie. The product walkthrough manages its own fresh users and needs no session here.
    { name: "setup", testMatch: "social-auth.setup.ts" },
    {
      name: "social-media",
      testMatch: "social-media.spec.ts",
      dependencies: ["setup"],
      use: { storageState: "test-results/social-user1-storage-state.json" },
    },
    { name: "social-product", testMatch: "social-product.spec.ts", timeout: 180_000 },
  ],
});
