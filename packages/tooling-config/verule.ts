import { defineConfig } from "@boringparts/verule";

import { noHostInference } from "./rules/no-host-inference.ts";
import { sourcesToCoreLayering } from "./rules/sources-to-core-layering.ts";

export default defineConfig({
  projects: [
    "tsconfig.json",
    "packages/template/tsconfig.json",
    "packages/tooling-config/tsconfig.json",
  ],
  rules: [noHostInference, sourcesToCoreLayering],
});
