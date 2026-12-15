// scripts/make-admin.ts — `bun run make-admin <email>`: give an existing account admin access.
import { sql } from "../db";

const email = process.argv[2]?.trim();
if (!email) {
  console.error("Usage: bun run make-admin you@example.com");
  process.exit(1);
}
if (!sql) {
  console.error("DATABASE_URL is not set. Run `bun run setup` first.");
  process.exit(1);
}
const rows = await sql`UPDATE users SET is_admin = true WHERE email = ${email} RETURNING email`;
if (rows.length === 0) {
  console.error(`No account found for ${email}. Sign up in the app first, then run this again.`);
  process.exit(1);
}
console.log(`✓ ${email} is now an admin. Reload the app and open Admin from the profile menu.`);
process.exit(0);
