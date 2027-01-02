import { fitPeerStatus, mcpServerStatus } from "@/lib/mcp-client";
import { PANTRY_TOOLS } from "@/lib/mcp-pantry";
import { EnvReloadHint } from "../parts";
import { TestFitButton } from "./TestFitButton";

const BADGES = {
  configured: ["Configured", "border-brand-line bg-brand-lo text-brand"],
  invalid: ["Needs a fix", "border-warn-line bg-warn-lo text-warn"],
  unset: ["Not set", "text-text-3"],
} as const;

function Row({ label, state, children }: { label: string; state: keyof typeof BADGES; children: React.ReactNode }) {
  const [badge, tone] = BADGES[state];
  return (
    <li className="grid gap-1.5 px-3.5 py-2.5">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className={`font-medium ${state === "unset" ? "text-text-3" : "text-text-1"}`}>{label}</span>
        <span className={`badge ${tone}`}>{badge}</span>
      </span>
      {children}
    </li>
  );
}

/** Both ends of the bridge, as .env sets them up. Never a token or an address. */
export function McpSection() {
  const server = mcpServerStatus(PANTRY_TOOLS);
  const fit = fitPeerStatus();
  const note = "text-[0.8rem] text-text-3 wrap-anywhere";
  return (
    <section id="fit" className="surface-card grid min-w-0 scroll-mt-20 gap-4 p-4 text-[0.84rem] leading-relaxed text-text-2 sm:p-5">
      <div>
        <h2 className="text-base font-semibold tracking-tight text-text-1">Fit &amp; MCP bridge</h2>
        <p className="mt-1">
          Optional. Lets Fit or another MCP client read your pantry and add to it, and lets recipes aim for Fit&apos;s targets.
        </p>
      </div>
      <ul className="surface-raised divide-y divide-line">
        <Row label="Pantry MCP server" state={server.problem ? "invalid" : server.state}>
          {server.problem && <p className="text-[0.8rem] text-warn wrap-anywhere">{server.problem}</p>}
          <p className={note}>
            {server.hint}
            {server.state === "configured" && <> Address: <code>/api/mcp</code> on this Pantry.</>}
          </p>
        </Row>
        <Row label="Fit" state={fit.state}>
          <p className={fit.state === "invalid" ? "text-[0.8rem] text-warn wrap-anywhere" : note}>{fit.hint}</p>
          {fit.state === "configured" && <TestFitButton />}
        </Row>
      </ul>
      <p className={note}>
        These come from <code>.env</code>, and a token is never shown. <EnvReloadHint />
      </p>
    </section>
  );
}
