// For tests only: lets `node --test` load app modules without Next, a database,
// a browser or the network. "@/..." resolves to the real file unless a stub is
// given for it. Stubs are module source text.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = new URL("../", import.meta.url);

/** @param {Record<string, string>} stubs */
export function stubModules(stubs) {
  const all = { "server-only": "export {}", ...stubs };
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier in all) {
        return { url: `data:text/javascript,${encodeURIComponent(all[specifier])}`, shortCircuit: true };
      }
      if (specifier.startsWith("@/")) {
        const file = [".ts", ""].map((ext) => new URL(specifier.slice(2) + ext, SRC)).find((u) => existsSync(u));
        if (file) return next(file.href, context);
      }
      return next(specifier, context);
    },
  });
}

/** Lets a test import components. Node strips types by itself, but knows no JSX. */
export function loadComponents() {
  registerHooks({
    resolve(specifier, context, next) {
      const base = specifier.startsWith("@/") ? new URL(specifier.slice(2), SRC) : specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
      const file = base && [".tsx", ".ts"].map((ext) => new URL(base.href + ext)).find((u) => existsSync(u));
      return next(file ? file.href : specifier, context);
    },
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      const compilerOptions = { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
      return { format: "module", source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions }).outputText, shortCircuit: true };
    },
  });
}

/** Stub for @/lib/tenant: every scope gets globalThis.fakeTx. */
export const FAKE_TENANT = "export const withHouseholdScope = (_id, fn) => fn(globalThis.fakeTx)";

/** Stub for the browser engine: each function is looked up on globalThis.fakeBot. */
export const FAKE_BOT = `
  const call = (name) => (...args) => globalThis.fakeBot[name](...args);
  export const stageCart = call("stageCart"), stageCartsParallel = call("stageCartsParallel"), inspectCart = call("inspectCart"),
    findAcrossStores = call("findAcrossStores");
`;
