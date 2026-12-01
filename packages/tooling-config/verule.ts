import { defineConfig } from "@boringparts/verule";

import { noImplicitHostPaths } from "./rules/no-implicit-host-paths.ts";
import { noProcessEnv } from "./rules/no-process-env.ts";
import { sourcesToCoreLayering } from "./rules/sources-to-core-layering.ts";

export default defineConfig({
  projects: [
    "tsconfig.json",
    "packages/template/tsconfig.json",
    "packages/tooling-config/tsconfig.json",
  ],
  rules: [noImplicitHostPaths, noProcessEnv, sourcesToCoreLayering],
});
