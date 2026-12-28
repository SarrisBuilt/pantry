import { PrismaClient } from "@prisma/client";

// The app's only database client. It connects as `app_user` (APP_DATABASE_URL),
// which is not a superuser and is subject to row-level security. Do not query
// it directly: use withHouseholdScope from @/lib/tenant, which binds the
// household per transaction. Nothing under src/ may use DATABASE_URL.
//
// Construction is LAZY (through a Proxy) so importing this module never reads
// the environment: `next build` runs without a database configured, and a
// missing setting surfaces on the first real query.
const globalForScoped = globalThis as unknown as { prismaScoped: PrismaClient | undefined };

function makeClient(): PrismaClient {
  const url = process.env.APP_DATABASE_URL;
  if (!url) throw new Error("APP_DATABASE_URL is not set");
  return new PrismaClient({
    datasources: { db: { url } },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

export const prismaScoped = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    globalForScoped.prismaScoped ??= makeClient();
    return Reflect.get(globalForScoped.prismaScoped, prop, receiver);
  },
}) as PrismaClient;
