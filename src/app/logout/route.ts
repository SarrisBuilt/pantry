import { destroySession } from "@/lib/auth";

export async function GET() {
  await destroySession();
  // Relative on purpose: behind a proxy or in a container the server does not
  // know the address the browser used.
  return new Response(null, { status: 303, headers: { Location: "/login" } });
}
