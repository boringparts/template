import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canLinkRoles,
  createWorkspaceSourceContext,
  definePreset,
  planProject,
  summarizePresets,
  type PackageRole,
  type PresetDefinition,
  type WorkspacePolicy,
  type WorkspaceRoot,
} from "../../src/index.ts";

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createSyntheticWorkspace(baseDir: string): {
  readonly workspaceRoot: WorkspaceRoot;
  readonly presets: readonly PresetDefinition[];
  readonly workspacePolicy: WorkspacePolicy;
} {
  writeJson(path.join(baseDir, "root", "package.json"), {
    name: "@acme/root",
    private: true,
    scripts: { check: "node scripts/check.ts" },
    devDependencies: { turbo: "^2.11.17" },
    devEngines: { runtime: { name: "node", version: "24.0.0" } },
    packageManager: "pnpm@12.30.1",
  });
  writeJson(path.join(baseDir, "root", "turbo.json"), {
    tasks: { lint: { tags: ["quality:light"] } },
  });
  mkdirSync(path.join(baseDir, "root", "resources"), { recursive: true });
  writeFileSync(
    path.join(baseDir, "root", "resources", "gitignore"),
    "node_modules/\ndist/\n.local/\n",
  );
  writeFileSync(
    path.join(baseDir, "root", "resources", "layer-a.Dockerfile"),
    "FROM scratch\nRUN echo same\n",
  );

  // Two CLI tools with single-entry bin
  writeJson(path.join(baseDir, "cli-a", "package.json"), {
    name: "@acme/cli-a",
    bin: { "ref-cli": "./dist/cli.js" },
  });
  // Two CLI tools with distinct multi-entry bins sharing only "shared-cmd"
  writeJson(path.join(baseDir, "cli-multi-a", "package.json"), {
    name: "@acme/cli-multi-a",
    bin: { "shared-cmd": "./dist/a.js", "alpha-aux": "./dist/a-aux.js" },
  });
  writeJson(path.join(baseDir, "cli-multi-b", "package.json"), {
    name: "@acme/cli-multi-b",
    bin: { "shared-cmd": "./dist/b.js", "beta-aux": "./dist/b-aux.js" },
  });

  // Shared library, node library, browser app, runtime service, native package
  writeJson(path.join(baseDir, "shared", "package.json"), {
    name: "@acme/shared-lib",
  });
  writeJson(path.join(baseDir, "node-lib", "package.json"), {
    name: "@acme/node-lib",
  });
  writeJson(path.join(baseDir, "web", "package.json"), {
    name: "@acme/web",
  });
  mkdirSync(path.join(baseDir, "web", "resources"), { recursive: true });
  writeFileSync(
    path.join(baseDir, "web", "resources", "browser.Dockerfile"),
    "RUN echo browser-layer\n",
  );
  writeJson(path.join(baseDir, "api", "package.json"), {
    name: "@acme/api",
  });
  mkdirSync(path.join(baseDir, "api", "resources"), { recursive: true });
  writeFileSync(
    path.join(baseDir, "api", "resources", "browser-dup.Dockerfile"),
    "RUN echo browser-layer\n",
  );
  writeFileSync(
    path.join(baseDir, "api", "resources", "browser-diff.Dockerfile"),
    "RUN echo different-browser-layer\n",
  );
  writeJson(path.join(baseDir, "native", "package.json"), {
    name: "@acme/native",
  });

  const workspaceRoot: WorkspaceRoot = {
    sourceDir: "root",
    resources: [
      { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
    ],
  };

  const presets: readonly PresetDefinition[] = [
    definePreset({
      alias: "stack",
      title: "Full Stack",
      description: "Service + two node libs + native",
      topology: "fixed",
      nodes: [
        {
          nodeId: "api",
          defaultName: "api",
          defaultPath: "apps/api",
          referencePackage: {
            sourceDir: "api",
            role: "runtime-service",
            publishable: false,
            environment: (ctx) => ({
              devcontainer: {
                layers: [
                  {
                    id: "browser",
                    dockerfileSourcePath: "resources/browser-dup.Dockerfile",
                  },
                ],
                buildArgs: {
                  POLICY_LINKER: ctx.workspacePolicy?.nodeLinker ?? "unset",
                },
              },
            }),
          },
        },
        {
          nodeId: "db",
          defaultName: "db",
          defaultPath: "packages/db",
          referencePackage: {
            sourceDir: "node-lib",
            packageName: "@acme/node-lib",
            role: "node-library",
            publishable: false,
          },
        },
        {
          nodeId: "migrations",
          defaultName: "migrations",
          defaultPath: "packages/migrations",
          referencePackage: {
            sourceDir: "node-lib",
            role: "node-library",
            publishable: false,
          },
        },
        {
          nodeId: "deploy",
          defaultName: "deploy",
          defaultPath: "packages/deploy",
          referencePackage: {
            sourceDir: "native",
            role: "native-package",
            publishable: false,
          },
        },
      ],
    }),
    definePreset({
      alias: "cli",
      title: "CLI",
      description: "CLI tool",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "cli",
          defaultName: "tool",
          defaultPath: "packages/tool",
          referencePackage: {
            sourceDir: "cli-a",
            role: "cli-tool",
            publishable: true,
          },
        },
      ],
    }),
    definePreset({
      alias: "cli-multi-a",
      title: "Multi CLI A",
      description: "Multi-entry CLI tool A",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "cli-multi-a",
          defaultName: "alpha",
          defaultPath: "packages/alpha",
          referencePackage: {
            sourceDir: "cli-multi-a",
            role: "cli-tool",
            publishable: true,
          },
        },
      ],
    }),
    definePreset({
      alias: "cli-multi-b",
      title: "Multi CLI B",
      description: "Multi-entry CLI tool B",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "cli-multi-b",
          defaultName: "beta",
          defaultPath: "packages/beta",
          referencePackage: {
            sourceDir: "cli-multi-b",
            role: "cli-tool",
            publishable: true,
          },
        },
      ],
    }),
    definePreset({
      alias: "web",
      title: "Web",
      description: "Browser app",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "web",
          defaultName: "web",
          defaultPath: "apps/web",
          referencePackage: {
            sourceDir: "web",
            role: "browser-app",
            publishable: false,
            environment: {
              devcontainer: {
                layers: [
                  {
                    id: "browser",
                    dockerfileSourcePath: "resources/browser.Dockerfile",
                  },
                ],
              },
            },
          },
        },
      ],
    }),
    definePreset({
      alias: "shared",
      title: "Shared",
      description: "Shared library",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "shared",
          defaultName: "shared",
          defaultPath: "packages/shared",
          referencePackage: {
            sourceDir: "shared",
            role: "shared-library",
            publishable: false,
          },
        },
      ],
    }),
  ];

  const workspacePolicy: WorkspacePolicy = {
    catalog: {},
    catalogs: {},
    overrides: {},
    allowBuilds: {},
    minimumReleaseAge: 1440,
    minimumReleaseAgeStrict: true,
    minimumReleaseAgeExclude: [],
    nodeLinker: "isolated",
    preferSymlinkedExecutables: true,
    shellEmulator: true,
    autoInstallPeers: false,
    injectWorkspacePackages: false,
    dedupeInjectedDeps: false,
    syncInjectedDepsAfterScripts: [],
  };

  return { workspaceRoot, presets, workspacePolicy };
}

void describe("summarizePresets and planProject primitives", () => {
  void it("deduplicates roles in appearance order in summarizePresets", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-sum-"));
    try {
      const { presets } = createSyntheticWorkspace(baseDir);
      const summaries = summarizePresets(presets);
      const stackSummary = summaries.find((item) => item.name === "stack");
      assert.ok(stackSummary);
      assert.deepStrictEqual(stackSummary.roles, [
        "runtime-service",
        "node-library",
        "native-package",
      ]);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  void it("enforces the complete 6x6 PackageRole directed link matrix through planProject and canLinkRoles", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-role-matrix-"));
    try {
      const { workspaceRoot } = createSyntheticWorkspace(baseDir);
      const source = createWorkspaceSourceContext(baseDir);
      const roles: readonly PackageRole[] = [
        "cli-tool",
        "runtime-service",
        "browser-app",
        "shared-library",
        "node-library",
        "native-package",
      ];
      const expectedMatrix: Readonly<
        Record<PackageRole, Readonly<Record<PackageRole, boolean>>>
      > = {
        "cli-tool": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": true,
          "node-library": true,
          "native-package": false,
        },
        "runtime-service": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": true,
          "node-library": true,
          "native-package": false,
        },
        "browser-app": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": true,
          "node-library": false,
          "native-package": false,
        },
        "shared-library": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": true,
          "node-library": false,
          "native-package": false,
        },
        "node-library": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": true,
          "node-library": true,
          "native-package": false,
        },
        "native-package": {
          "cli-tool": false,
          "runtime-service": false,
          "browser-app": false,
          "shared-library": false,
          "node-library": false,
          "native-package": false,
        },
      };

      for (const consumerRole of roles) {
        for (const providerRole of roles) {
          const expected = expectedMatrix[consumerRole][providerRole];
          const edge = `${consumerRole} -> ${providerRole}`;
          assert.equal(
            canLinkRoles(consumerRole, providerRole),
            expected,
            `canLinkRoles mismatch for ${edge}`,
          );

          const result = planProject({
            cwd: baseDir,
            dir: "role-matrix-ws",
            presetSpecs: ["consumer", "provider"],
            linkSpecs: ["packages/consumer:packages/provider"],
            source,
            workspaceRoot,
            presets: [
              definePreset({
                alias: "consumer",
                title: "Consumer",
                description: `Consumer (${consumerRole})`,
                topology: "configurable-primary-package",
                nodes: [
                  {
                    nodeId: "consumer",
                    defaultName: "consumer",
                    defaultPath: "packages/consumer",
                    referencePackage: {
                      sourceDir: "shared",
                      role: consumerRole,
                      publishable: false,
                    },
                  },
                ],
              }),
              definePreset({
                alias: "provider",
                title: "Provider",
                description: `Provider (${providerRole})`,
                topology: "configurable-primary-package",
                nodes: [
                  {
                    nodeId: "provider",
                    defaultName: "provider",
                    defaultPath: "packages/provider",
                    referencePackage: {
                      sourceDir: "node-lib",
                      role: providerRole,
                      publishable: false,
                    },
                  },
                ],
              }),
            ],
          });

          if (expected) {
            assert.equal(
              result.ok,
              true,
              `Expected legal link ${edge} to succeed`,
            );
            if (result.ok) {
              assert.deepStrictEqual(result.blueprint.links, [
                {
                  consumerPath: "packages/consumer",
                  providerPath: "packages/provider",
                  consumerPackageName: "@role-matrix-ws/consumer",
                  providerPackageName: "@role-matrix-ws/provider",
                },
              ]);
            }
          } else {
            assert.equal(
              result.ok,
              false,
              `Expected illegal link ${edge} to fail`,
            );
            if (!result.ok) {
              assert.deepStrictEqual(
                result.issues,
                [
                  {
                    code: "UNSUPPORTED_LINK",
                    message: `Package "packages/consumer" (${consumerRole}) cannot link to "packages/provider" (${providerRole}).`,
                  },
                ],
                `Expected ${edge} to fail solely due to role link validation`,
              );
            }
          }
        }
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  void it("reports CLI bin conflicts independently when package names and paths are distinct", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-bin-conflict-"));
    try {
      const { workspaceRoot, presets } = createSyntheticWorkspace(baseDir);
      const source = createWorkspaceSourceContext(baseDir);

      // Multi-entry vs multi-entry: distinct names (@bin-conflict-ws/alpha vs @bin-conflict-ws/beta) and paths
      const multiBinConflict = planProject({
        cwd: baseDir,
        dir: "bin-conflict-ws",
        presetSpecs: ["cli-multi-a", "cli-multi-b"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(multiBinConflict.ok, false);
      if (!multiBinConflict.ok) {
        assert.deepStrictEqual(multiBinConflict.issues, [
          {
            code: "CONFLICTING_PACKAGE_IDENTITY",
            message:
              'Duplicate CLI command name "shared-cmd" across "packages/alpha" and "packages/beta".',
          },
        ]);
      }

      // Single-entry (renamed to leafName) vs multi-entry: distinct names and paths
      const mixedBinConflict = planProject({
        cwd: baseDir,
        dir: "bin-conflict-ws",
        presetSpecs: ["cli:shared-cmd:packages/single-cli", "cli-multi-b"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(mixedBinConflict.ok, false);
      if (!mixedBinConflict.ok) {
        assert.deepStrictEqual(mixedBinConflict.issues, [
          {
            code: "CONFLICTING_PACKAGE_IDENTITY",
            message:
              'Duplicate CLI command name "shared-cmd" across "packages/single-cli" and "packages/beta".',
          },
        ]);
      }

      // Control: distinct names, paths, and bin keys succeed
      const disjointBins = planProject({
        cwd: baseDir,
        dir: "bin-conflict-ws",
        presetSpecs: ["cli:unique-cmd:packages/single-cli", "cli-multi-b"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(disjointBins.ok, true);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  void it("enforces duplicate identity, reserved paths, packageName mismatches, and environment deduplication/conflicts", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-plan-"));
    try {
      const { workspaceRoot, presets, workspacePolicy } =
        createSyntheticWorkspace(baseDir);
      const source = createWorkspaceSourceContext(baseDir);

      // Valid plan with environment layer deduplication across web + api
      const validPlan = planProject({
        cwd: baseDir,
        dir: "my-workspace",
        presetSpecs: ["stack", "web", "shared", "cli:my-cli"],
        linkSpecs: ["apps/web:packages/shared", "apps/api:packages/db"],
        source,
        workspaceRoot,
        presets,
        workspacePolicy,
      });
      assert.equal(validPlan.ok, true);
      if (validPlan.ok) {
        assert.equal(validPlan.blueprint.scope, "my-workspace");
        assert.equal(validPlan.blueprint.links.length, 2);
        const dbInstance = validPlan.blueprint.instances.find(
          (i) => i.nodeId === "db",
        );
        assert.ok(dbInstance);
        assert.equal(
          dbInstance.dependencyBindings.get("@acme/node-lib"),
          "@my-workspace/db",
        );
      }

      // Duplicate package name with distinct paths
      const duplicateName = planProject({
        cwd: baseDir,
        dir: "dup-name-ws",
        presetSpecs: ["shared:dup:packages/one", "shared:dup:packages/two"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(duplicateName.ok, false);
      if (!duplicateName.ok) {
        assert.deepStrictEqual(duplicateName.issues, [
          {
            code: "CONFLICTING_PACKAGE_IDENTITY",
            message:
              'Duplicate package name "@dup-name-ws/dup" at "packages/one" and "packages/two".',
          },
        ]);
      }

      // Duplicate package path with distinct names
      const duplicatePath = planProject({
        cwd: baseDir,
        dir: "dup-path-ws",
        presetSpecs: ["shared:one:packages/same", "shared:two:packages/same"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(duplicatePath.ok, false);
      if (!duplicatePath.ok) {
        assert.deepStrictEqual(duplicatePath.issues, [
          {
            code: "CONFLICTING_PACKAGE_IDENTITY",
            message:
              'Duplicate package path "packages/same" for "@dup-path-ws/one" and "@dup-path-ws/two".',
          },
        ]);
      }

      // Reserved package path (dist/ is in root gitignore) and dot-prefixed hidden dir
      const reservedPath = planProject({
        cwd: baseDir,
        dir: "reserved-ws",
        presetSpecs: ["shared:helper:dist/helper"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(reservedPath.ok, false);
      if (!reservedPath.ok) {
        assert.ok(
          reservedPath.issues.some((i) => i.code === "RESERVED_PACKAGE_PATH"),
        );
      }

      // Unsupported link (browser-app -> node-library)
      const badLink = planProject({
        cwd: baseDir,
        dir: "bad-link-ws",
        presetSpecs: ["stack", "web"],
        linkSpecs: ["apps/web:packages/db"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(badLink.ok, false);
      if (!badLink.ok) {
        assert.ok(badLink.issues.some((i) => i.code === "UNSUPPORTED_LINK"));
      }

      // Conflicting environment metadata (different Dockerfile content for same layer id)
      const conflictEnvPresets: readonly PresetDefinition[] = [
        ...presets,
        definePreset({
          alias: "conflict-web",
          title: "Conflict Web",
          description: "Conflicting layer",
          topology: "configurable-primary-package",
          nodes: [
            {
              nodeId: "conflict-web",
              defaultName: "cweb",
              defaultPath: "apps/cweb",
              referencePackage: {
                sourceDir: "web",
                role: "browser-app",
                publishable: false,
                environment: {
                  devcontainer: {
                    layers: [
                      {
                        id: "browser",
                        dockerfileSourcePath:
                          "../api/resources/browser-diff.Dockerfile",
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
      ];
      const traversalLayer = planProject({
        cwd: baseDir,
        dir: "traversal-ws",
        presetSpecs: ["conflict-web"],
        source,
        workspaceRoot,
        presets: conflictEnvPresets,
      });
      assert.equal(traversalLayer.ok, false);
      if (!traversalLayer.ok) {
        assert.ok(
          traversalLayer.issues.some(
            (i) => i.code === "DIRECTORY_OWNERSHIP_VIOLATION",
          ),
        );
      }

      // Conflicting layer content within valid relative paths
      const conflictLayerContentPresets: readonly PresetDefinition[] = [
        presets[0]!, // api has id: "browser" with browser-dup.Dockerfile
        definePreset({
          alias: "diff-browser",
          title: "Diff Browser",
          description: "Different browser layer content",
          topology: "configurable-primary-package",
          nodes: [
            {
              nodeId: "diff",
              defaultName: "diff",
              defaultPath: "apps/diff",
              referencePackage: {
                sourceDir: "api",
                role: "browser-app",
                publishable: false,
                environment: {
                  devcontainer: {
                    layers: [
                      {
                        id: "browser",
                        dockerfileSourcePath:
                          "resources/browser-diff.Dockerfile",
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
      ];
      const layerConflict = planProject({
        cwd: baseDir,
        dir: "layer-conflict-ws",
        presetSpecs: ["stack", "diff-browser"],
        source,
        workspaceRoot,
        presets: conflictLayerContentPresets,
      });
      assert.equal(layerConflict.ok, false);
      if (!layerConflict.ok) {
        assert.ok(
          layerConflict.issues.some(
            (i) => i.code === "CONFLICTING_ENVIRONMENT_METADATA",
          ),
        );
      }

      // Explicit packageName mismatch against package.json name
      const mismatchPreset = definePreset({
        alias: "mismatch",
        title: "Mismatch",
        description: "Name mismatch",
        topology: "configurable-primary-package",
        nodes: [
          {
            nodeId: "m",
            defaultName: "m",
            defaultPath: "packages/m",
            referencePackage: {
              sourceDir: "shared",
              packageName: "@acme/wrong-name",
              role: "shared-library",
              publishable: false,
            },
          },
        ],
      });
      const mismatchPlan = planProject({
        cwd: baseDir,
        dir: "mismatch-ws",
        presetSpecs: ["mismatch"],
        source,
        workspaceRoot,
        presets: [mismatchPreset],
      });
      assert.equal(mismatchPlan.ok, false);
      if (!mismatchPlan.ok) {
        assert.ok(
          mismatchPlan.issues.some(
            (i) => i.code === "CONFLICTING_PACKAGE_IDENTITY",
          ),
        );
      }

      // Fixed topology nodes must also validate defaultPath against reserved & two-segment rules
      const fixedReservedPreset = definePreset({
        alias: "fixed-reserved",
        title: "Fixed Reserved",
        description: "Fixed preset using reserved defaultPath",
        topology: "fixed",
        nodes: [
          {
            nodeId: "app",
            defaultName: "app",
            defaultPath: "dist/app",
            referencePackage: {
              sourceDir: "web",
              role: "browser-app",
              publishable: false,
            },
          },
        ],
      });
      const fixedReservedPlan = planProject({
        cwd: baseDir,
        dir: "fixed-reserved-ws",
        presetSpecs: ["fixed-reserved"],
        source,
        workspaceRoot,
        presets: [fixedReservedPreset],
      });
      assert.equal(fixedReservedPlan.ok, false);
      if (!fixedReservedPlan.ok) {
        assert.ok(
          fixedReservedPlan.issues.some(
            (i) => i.code === "RESERVED_PACKAGE_PATH",
          ),
        );
      }

      const fixedSingleSegmentPreset = definePreset({
        alias: "fixed-single",
        title: "Fixed Single Segment",
        description: "Fixed preset using single-segment defaultPath",
        topology: "fixed",
        nodes: [
          {
            nodeId: "app",
            defaultName: "app",
            defaultPath: "app",
            referencePackage: {
              sourceDir: "web",
              role: "browser-app",
              publishable: false,
            },
          },
        ],
      });
      const fixedSingleSegmentPlan = planProject({
        cwd: baseDir,
        dir: "fixed-single-ws",
        presetSpecs: ["fixed-single"],
        source,
        workspaceRoot,
        presets: [fixedSingleSegmentPreset],
      });
      assert.equal(fixedSingleSegmentPlan.ok, false);
      if (!fixedSingleSegmentPlan.ok) {
        assert.ok(
          fixedSingleSegmentPlan.issues.some(
            (i) => i.code === "INVALID_PACKAGE_PATH",
          ),
        );
      }

      // Configurable preset with underscore leaf name and derived path must fail consistently at planning time
      const derivedUnderscorePathPlan = planProject({
        cwd: baseDir,
        dir: "underscore-derived-ws",
        presetSpecs: ["cli:my_cli"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(derivedUnderscorePathPlan.ok, false);
      if (!derivedUnderscorePathPlan.ok) {
        assert.ok(
          derivedUnderscorePathPlan.issues.some(
            (i) => i.code === "INVALID_PACKAGE_PATH",
          ),
        );
      }

      // Underscore/dot-prefixed invalid package leaf names still report INVALID_PACKAGE_NAME
      for (const badSpec of ["shared:_core", "shared:.core"]) {
        const badLeafPlan = planProject({
          cwd: baseDir,
          dir: "bad-leaf-ws",
          presetSpecs: [badSpec],
          source,
          workspaceRoot,
          presets,
        });
        assert.equal(badLeafPlan.ok, false);
        if (!badLeafPlan.ok) {
          assert.ok(
            badLeafPlan.issues.some((i) => i.code === "INVALID_PACKAGE_NAME"),
          );
        }
      }

      // Underscore package leaf name with an explicit safe two-segment path succeeds for planning and linking
      const explicitSafePathPlan = planProject({
        cwd: baseDir,
        dir: "explicit-safe-path-ws",
        presetSpecs: ["cli:my_cli:packages/my-cli", "shared"],
        linkSpecs: ["packages/my-cli:packages/shared"],
        source,
        workspaceRoot,
        presets,
      });
      assert.equal(explicitSafePathPlan.ok, true);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  void it("reports unknown presets, syntax errors, fixed topology overrides, invalid scopes, and dot-prefixed reserved paths", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-req-errors-"));
    try {
      const { workspaceRoot, presets } = createSyntheticWorkspace(baseDir);
      const source = createWorkspaceSourceContext(baseDir);

      const cases: readonly {
        readonly label: string;
        readonly dir: string;
        readonly scope?: string;
        readonly presetSpecs: readonly string[];
        readonly linkSpecs?: readonly string[];
        readonly expectedCode: string;
      }[] = [
        {
          label: "unknown preset",
          dir: "valid-ws",
          presetSpecs: ["missing-preset"],
          expectedCode: "PRESET_UNKNOWN",
        },
        {
          label: "empty preset list",
          dir: "valid-ws",
          presetSpecs: [],
          expectedCode: "INVALID_PRESET_SPEC",
        },
        {
          label: "malformed preset spec",
          dir: "valid-ws",
          presetSpecs: ["shared:"],
          expectedCode: "INVALID_PRESET_SPEC",
        },
        {
          label: "fixed topology override",
          dir: "valid-ws",
          presetSpecs: ["stack:custom"],
          expectedCode: "FIXED_TOPOLOGY_OVERRIDE",
        },
        {
          label: "malformed link spec",
          dir: "valid-ws",
          presetSpecs: ["shared"],
          linkSpecs: ["bad-link-syntax"],
          expectedCode: "INVALID_LINK_SPEC",
        },
        {
          label: "invalid explicit scope",
          dir: "valid-ws",
          scope: "Bad Scope",
          presetSpecs: ["shared"],
          expectedCode: "INVALID_PACKAGE_SCOPE",
        },
        {
          label: "invalid repository default scope",
          dir: "Invalid_Repo",
          presetSpecs: ["shared"],
          expectedCode: "INVALID_REPOSITORY_SCOPE",
        },
        {
          label: "dot-prefixed reserved path",
          dir: "valid-ws",
          presetSpecs: ["shared:helper:.hidden/helper"],
          expectedCode: "RESERVED_PACKAGE_PATH",
        },
      ];

      for (const testCase of cases) {
        const result = planProject({
          cwd: baseDir,
          dir: testCase.dir,
          ...(testCase.scope === undefined ? {} : { scope: testCase.scope }),
          presetSpecs: testCase.presetSpecs,
          ...(testCase.linkSpecs === undefined
            ? {}
            : { linkSpecs: testCase.linkSpecs }),
          source,
          workspaceRoot,
          presets,
        });
        assert.equal(result.ok, false, testCase.label);
        if (!result.ok) {
          assert.equal(
            result.issues.length,
            1,
            `${testCase.label}: expected single issue, got ${JSON.stringify(result.issues)}`,
          );
          assert.equal(
            result.issues[0]?.code,
            testCase.expectedCode,
            testCase.label,
          );
        }
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  void it("rejects ancestor path conflicts in declared resources without writing to disk and allows adjacent paths", () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-ancestor-plan-"));
    try {
      const { workspaceRoot, presets } = createSyntheticWorkspace(baseDir);
      const source = createWorkspaceSourceContext(baseDir);

      // 1. Root resource "packages" conflicts with subpackage "packages/my-bin".
      const rootFileVsSubpackage = planProject({
        cwd: baseDir,
        dir: "conflict-root-ws",
        presetSpecs: ["cli:my-bin"],
        source,
        workspaceRoot: {
          ...workspaceRoot,
          resources: [
            ...(workspaceRoot.resources ?? []),
            { sourcePath: "resources/gitignore", targetPath: "packages" },
          ],
        },
        presets,
      });
      assert.equal(rootFileVsSubpackage.ok, false);
      if (!rootFileVsSubpackage.ok) {
        assert.deepStrictEqual(rootFileVsSubpackage.issues, [
          {
            code: "DIRECTORY_OWNERSHIP_VIOLATION",
            message:
              'Workspace root resource "packages" conflicts with subpackage directory "packages/my-bin".',
          },
        ]);
      }
      assert.equal(existsSync(path.join(baseDir, "conflict-root-ws")), false);

      // 2. Root resources conflict with each other in both declaration orders.
      for (const targets of [
        ["cfg", "cfg/nested.json"],
        ["cfg/nested.json", "cfg"],
      ] as const) {
        const result = planProject({
          cwd: baseDir,
          dir: "conflict-res-ws",
          presetSpecs: ["shared"],
          source,
          workspaceRoot: {
            ...workspaceRoot,
            resources: [
              ...(workspaceRoot.resources ?? []),
              ...targets.map((targetPath) => ({
                sourcePath: "resources/gitignore",
                targetPath,
              })),
            ],
          },
          presets,
        });
        assert.equal(
          result.ok,
          false,
          `Expected root resource conflict for ${targets.join(" vs ")}`,
        );
        if (!result.ok) {
          assert.equal(
            result.issues.some(
              (issue) => issue.code === "DIRECTORY_OWNERSHIP_VIOLATION",
            ),
            true,
          );
        }
      }

      // 3. Subpackage resources conflict with each other in both declaration orders.
      for (const targets of [
        ["assets", "assets/logo.txt"],
        ["assets/logo.txt", "assets"],
      ] as const) {
        const subConflictPreset = definePreset({
          alias: "sub-conflict",
          title: "Sub Conflict",
          description: "Subpackage with conflicting resources",
          topology: "configurable-primary-package",
          nodes: [
            {
              nodeId: "sub",
              defaultName: "sub",
              defaultPath: "packages/sub",
              referencePackage: {
                sourceDir: "shared",
                role: "shared-library",
                publishable: false,
                resources: targets.map((targetPath) => ({
                  sourcePath: "package.json",
                  targetPath,
                })),
              },
            },
          ],
        });
        const result = planProject({
          cwd: baseDir,
          dir: "sub-conflict-ws",
          presetSpecs: ["sub-conflict"],
          source,
          workspaceRoot,
          presets: [subConflictPreset],
        });
        assert.equal(
          result.ok,
          false,
          `Expected subpackage resource conflict for ${targets.join(" vs ")}`,
        );
        if (!result.ok) {
          assert.equal(
            result.issues.some(
              (issue) => issue.code === "DIRECTORY_OWNERSHIP_VIOLATION",
            ),
            true,
          );
        }
      }

      // 4. Valid adjacent paths ("packages-extra", "packages/extra.txt", sibling "cfg/*.json") pass.
      const adjacentPlan = planProject({
        cwd: baseDir,
        dir: "adjacent-ws",
        presetSpecs: ["cli:my-bin"],
        source,
        workspaceRoot: {
          ...workspaceRoot,
          resources: [
            ...(workspaceRoot.resources ?? []),
            { sourcePath: "resources/gitignore", targetPath: "packages-extra" },
            {
              sourcePath: "resources/gitignore",
              targetPath: "packages/extra.txt",
            },
            { sourcePath: "resources/gitignore", targetPath: "cfg/a.json" },
            { sourcePath: "resources/gitignore", targetPath: "cfg/b.json" },
          ],
        },
        presets,
      });
      assert.equal(adjacentPlan.ok, true);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
