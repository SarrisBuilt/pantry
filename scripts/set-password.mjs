#!/usr/bin/env node
// Turns a password into the AUTH_PASSWORD_HASH line for .env. The bcrypt hash is
// printed base64url-encoded: a raw one contains "$", which .env readers expand.
import { createInterface } from "node:readline/promises";
import bcrypt from "bcryptjs";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question("New password: ");
rl.close();
if (password.length < 8) {
  console.error("Use at least 8 characters.");
  process.exit(1);
}
// bcrypt ignores everything after 72 bytes.
if (Buffer.byteLength(password) > 72) {
  console.error("Use at most 72 bytes.");
  process.exit(1);
}
const hash = await bcrypt.hash(password, 12);
console.log("\nPut this line in .env, then restart the app:\n");
console.log(`AUTH_PASSWORD_HASH=${Buffer.from(hash).toString("base64url")}\n`);
