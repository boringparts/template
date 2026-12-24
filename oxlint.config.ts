import lintConfiguration from "@boringparts/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      // Keep source loading independent of core composition and package barrels.
      files: ["packages/template/src/sources/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                regex:
                  "^(?:\\./)?(?:\\.\\./)+core(?:/|$)|^(?:\\./)?(?:\\.\\./)+(?:index(?:\\.(?:[cm]?[jt]s))?)?$|^\\.\\.$|^@boringparts/template(?:/|$)",
                message:
                  "Keep packages/template/src/sources independent of src/core and package entrypoints.",
              },
            ],
          },
        ],
      },
    },
  ],
});
