// scripts/setup.ts — one-command local setup: `bun run setup`. Safe to re-run: it never overwrites
// an existing .env value or touches existing data.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const envPath = join(root, ".env");

const ok = (m: string) => console.log(`✓ ${m}`);
const fail = (m: string): never => { console.error(`✗ ${m}`); process.exit(1); };
const run = (cmd: string[], env: Record<string, string | undefined> = process.env) =>
  Bun.spawnSync(cmd, { cwd: root, env, stdout: "inherit", stderr: "inherit" }).exitCode === 0;
const readEnv = (key: string) =>
  readFileSync(envPath, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"))?.[1]?.trim() ?? "";

// 1. .env with a generated JWT secret
if (!existsSync(envPath)) {
  copyFileSync(join(root, ".env.example"), envPath);
  ok("Created .env from .env.example");
}
if (readEnv("JWT_SECRET") === "change_me_to_a_long_random_secret") {
  const secret = crypto.randomUUID() + crypto.randomUUID();
  writeFileSync(envPath, readFileSync(envPath, "utf8").replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`));
  ok("Generated JWT_SECRET");
}

// 2. Database (Postgres + pgvector in Docker)
if (!Bun.which("docker")) fail("Docker not found. Install Docker Desktop (or Docker Engine + Compose), then re-run.");
console.log("… Starting the database (the first run downloads the image)");
if (!run(["docker", "compose", "up", "-d", "--wait"])) fail("Could not start the database. Is Docker running? See the error above.");
ok("Database is running");

// 3. Chrome, used by the crawler
const { default: puppeteer } = await import("puppeteer");
const chromePath = await Promise.resolve().then(() => puppeteer.executablePath()).catch(() => "");
if (chromePath && existsSync(chromePath)) ok("Chrome for the crawler is installed");
else if (run([process.execPath, "x", "puppeteer", "browsers", "install", "chrome"])) ok("Installed Chrome for the crawler");
else fail("Could not install Chrome. See the error above.");

// 4. Schema. A child process, so it reads the .env we may have just written.
const childEnv = { ...process.env, DATABASE_URL: readEnv("DATABASE_URL") };
if (!run([process.execPath, "-e", 'await (await import("./db.ts")).initDb(); process.exit(0)'], childEnv)) {
  fail("Could not prepare the database. Check DATABASE_URL in .env.");
}
ok("Database schema is ready");

const key = readEnv("OPENAI_API_KEY");
console.log("\nNext steps:");
if (!key || key === "your_openai_api_key") console.log("  • Put your OpenAI API key in .env (OPENAI_API_KEY=sk-...)");
console.log("  • bun run dev                          start the app at http://localhost:3000");
console.log("  • Sign up in the app, then:");
console.log("    bun run make-admin you@example.com   unlock the admin panel, where you add docs");
