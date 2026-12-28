// Typed entry point for the app. The rules live in the .mjs file so the browser
// engine and the scripts, which run without a TypeScript step, share them.
export {
  isAllowedInstacartPageUrl,
  isValidStoreSlug,
  parseInstacartProductUrl,
  productUrlForStore,
} from "./instacart-url.mjs";
