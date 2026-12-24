import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { parse as parseYaml } from "yaml";

import {
  buildProjectProjection,
  createWorkspaceSourceContext,
  definePreset,
  planProject,
  validateWorkspacePolicy,
  type PackageRole,
  type PresetDefinition,
  type ProjectBlueprint,
  type ProjectProjection,
  type SingletonPackage,
  type WorkspaceRoot,
} from "../../src/index.ts";

const propertySeed = 0x20261224;
const trialCount = 80;

const allRoles: readonly PackageRole[] = [
  "cli-tool",
  "runtime-service",
  "browser-app",
  "shared-library",
  "node-library",
  "native-package",
];

// Independent literal role compatibility matrix (row = consumer, col = provider).
const roleLinkMatrix: Readonly<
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

const depFields = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

type DepField = (typeof depFields)[number];

type GeneratedSingletonSpec = {
  readonly id: string;
  readonly refName: string;
  readonly defaultName: string;
  readonly defaultPath: string;
  readonly depField: DepField;
  readonly depIds: readonly string[];
  readonly undeclaredId: string | undefined;
  readonly usesCatalog: boolean;
};

type GeneratedPresetSpec = {
  readonly alias: string;
  readonly role: PackageRole;
  readonly leafName: string;
  readonly pkgPath: string;
  readonly publishable: boolean;
  readonly hasDevScript: boolean;
  readonly usesCatalog: boolean;
  readonly singletonDepId: string | undefined;
  readonly multiBin: boolean;
};

type GeneratedScenario = {
  readonly dir: string;
  readonly scope: string | undefined;
  readonly rootSingletonDepId: string | undefined;
  readonly singletons: readonly GeneratedSingletonSpec[];
  readonly singletonOrder: readonly string[];
  readonly permutedSingletonOrder: readonly string[];
  readonly businessPresets: readonly GeneratedPresetSpec[];
  readonly presetSpecs: readonly string[];
  readonly permutedPresetSpecs: readonly string[];
  readonly includeFixedStack: boolean;
  readonly fixedStackSingletonDepId: string | undefined;
  readonly legalLinks: readonly string[];
  readonly permutedLegalLinks: readonly string[];
  readonly illegalLink:
    | {
        readonly spec: string;
        readonly consumerRole: PackageRole;
        readonly providerRole: PackageRole;
      }
    | undefined;
};

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[nextInt(rng, 0, items.length - 1)]!;
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = nextInt(rng, 0, index);
    const current = copy[index]!;
    copy[index] = copy[swapIndex]!;
    copy[swapIndex] = current;
  }
  return copy;
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeBlueprint(blueprint: ProjectBlueprint): unknown {
  return {
    repositoryName: blueprint.repositoryName,
    scope: blueprint.scope,
    instances: [...blueprint.instances]
      .toSorted((left, right) => compareStrings(left.path, right.path))
      .map((instance) => ({
        presetAlias: instance.presetAlias,
        nodeId: instance.nodeId,
        leafName: instance.leafName,
        packageName: instance.packageName,
        path: instance.path,
        singleton: instance.singleton,
        dependencyBindings: [...instance.dependencyBindings.entries()].toSorted(
          ([left], [right]) => compareStrings(left, right),
        ),
        linkedProviders: [...instance.linkedProviders].toSorted(compareStrings),
      })),
    links: [...blueprint.links].toSorted((left, right) =>
      compareStrings(
        `${left.consumerPath}->${left.providerPath}`,
        `${right.consumerPath}->${right.providerPath}`,
      ),
    ),
  };
}

function isNormalizedRelativePath(filePath: string): boolean {
  if (
    filePath.length === 0 ||
    filePath.startsWith("/") ||
    filePath.endsWith("/") ||
    filePath.includes("\\") ||
    filePath.includes("\0")
  ) {
    return false;
  }
  return filePath
    .split("/")
    .every(
      (segment) => segment.length > 0 && segment !== "." && segment !== "..",
    );
}

function generateScenario(rng: () => number, trial: number): GeneratedScenario {
  const dir = `prop-ws-${String(trial)}`;
  const scopeRoll = nextInt(rng, 0, 2);
  const scope =
    scopeRoll === 0
      ? undefined
      : scopeRoll === 1
        ? `demo-${String(trial % 5)}`
        : `@org-${String(trial % 4)}`;

  const singletonCount = nextInt(rng, 0, 4);
  const singletonIds = Array.from(
    { length: singletonCount },
    (_, index) => `s${String(index)}`,
  );
  const singletons: GeneratedSingletonSpec[] = singletonIds.map((id, index) => {
    const candidates = singletonIds.slice(index + 1);
    const depIds = candidates.filter(() => rng() < 0.6);
    const nonDepCandidates = singletonIds.filter(
      (candidate) => candidate !== id && !depIds.includes(candidate),
    );
    const undeclaredId =
      nonDepCandidates.length > 0 && rng() < 0.5
        ? pick(rng, nonDepCandidates)
        : undefined;
    return {
      id,
      refName: `@vendor/${id}`,
      defaultName: `sing-${id}`,
      defaultPath: `packages/sing-${id}`,
      depField: pick(rng, depFields),
      depIds,
      undeclaredId,
      usesCatalog: rng() < 0.5,
    };
  });

  const singletonOrder = shuffle(rng, singletonIds);
  const permutedSingletonOrder =
    singletonIds.length > 1
      ? [...singletonOrder].toReversed()
      : [...singletonOrder];

  const rootSingletonDepId =
    singletonIds.length > 0 && rng() < 0.6
      ? pick(rng, singletonIds)
      : undefined;

  const businessCount = nextInt(rng, 1, 4);
  const topDirs = ["packages", "apps", "crates"] as const;
  const businessPresets: GeneratedPresetSpec[] = Array.from(
    { length: businessCount },
    (_, index) => {
      const role = pick(rng, allRoles);
      const leafName = `pkg-${String(index)}`;
      const topDir =
        role === "browser-app" || role === "runtime-service"
          ? "apps"
          : role === "native-package"
            ? "crates"
            : pick(rng, topDirs);
      return {
        alias: `preset-${String(index)}`,
        role,
        leafName,
        pkgPath: `${topDir}/${leafName}`,
        publishable: rng() < 0.4,
        hasDevScript: role === "browser-app" || rng() < 0.3,
        usesCatalog: rng() < 0.5,
        singletonDepId:
          singletonIds.length > 0 && rng() < 0.65
            ? pick(rng, singletonIds)
            : undefined,
        multiBin: role === "cli-tool" && rng() < 0.5,
      };
    },
  );

  const includeFixedStack = rng() < 0.4;
  const fixedStackSingletonDepId =
    includeFixedStack && singletonIds.length > 0 && rng() < 0.7
      ? pick(rng, singletonIds)
      : undefined;

  const presetSpecs = [
    ...businessPresets.map((item) => item.alias),
    ...(includeFixedStack ? ["fixed-stack"] : []),
  ];
  const permutedPresetSpecs = shuffle(rng, presetSpecs);

  const linkableNodes: {
    readonly pkgPath: string;
    readonly role: PackageRole;
  }[] = [
    ...businessPresets.map((item) => ({
      pkgPath: item.pkgPath,
      role: item.role,
    })),
    ...(includeFixedStack
      ? [
          { pkgPath: "apps/stack-api", role: "runtime-service" as const },
          { pkgPath: "packages/stack-db", role: "node-library" as const },
        ]
      : []),
  ];

  const allLegalLinks: string[] = [];
  const allIllegalLinks: {
    readonly spec: string;
    readonly consumerRole: PackageRole;
    readonly providerRole: PackageRole;
  }[] = [];

  for (const consumer of linkableNodes) {
    for (const provider of linkableNodes) {
      if (consumer.pkgPath === provider.pkgPath) {
        continue;
      }
      const spec = `${consumer.pkgPath}:${provider.pkgPath}`;
      if (roleLinkMatrix[consumer.role][provider.role]) {
        allLegalLinks.push(spec);
      } else {
        allIllegalLinks.push({
          spec,
          consumerRole: consumer.role,
          providerRole: provider.role,
        });
      }
    }
  }

  const chosenLegal = shuffle(rng, allLegalLinks).slice(
    0,
    Math.min(3, allLegalLinks.length),
  );
  // Occasionally duplicate a legal link to verify idempotent deduplication.
  const legalLinks =
    chosenLegal.length > 0 && rng() < 0.35
      ? [...chosenLegal, chosenLegal[0]!]
      : chosenLegal;
  const permutedLegalLinks = shuffle(rng, legalLinks);
  const illegalLink =
    allIllegalLinks.length > 0 ? pick(rng, allIllegalLinks) : undefined;

  return {
    dir,
    scope,
    rootSingletonDepId,
    singletons,
    singletonOrder,
    permutedSingletonOrder,
    businessPresets,
    presetSpecs,
    permutedPresetSpecs,
    includeFixedStack,
    fixedStackSingletonDepId,
    legalLinks,
    permutedLegalLinks,
    illegalLink,
  };
}

function materializeScenarioFixtures(
  trialDir: string,
  scenario: GeneratedScenario,
): {
  readonly workspaceRoot: WorkspaceRoot;
  readonly singletonPackagesById: ReadonlyMap<string, SingletonPackage>;
  readonly presets: readonly PresetDefinition[];
} {
  const singletonById = new Map(
    scenario.singletons.map((spec) => [spec.id, spec]),
  );

  // Root template
  const rootDir = path.join(trialDir, "templates", "root");
  mkdirSync(path.join(rootDir, "resources", "devcontainer"), {
    recursive: true,
  });
  const rootDevDeps: Record<string, string> = { turbo: "catalog:" };
  if (scenario.rootSingletonDepId !== undefined) {
    const target = singletonById.get(scenario.rootSingletonDepId)!;
    rootDevDeps[target.refName] = "workspace:*";
  }
  writeJson(path.join(rootDir, "package.json"), {
    name: "@vendor/root",
    private: true,
    scripts: { check: "node scripts/check.ts" },
    devDependencies: rootDevDeps,
    devEngines: { runtime: { name: "node", version: "24.0.0" } },
    packageManager: "pnpm@12.30.1",
  });
  writeJson(path.join(rootDir, "turbo.json"), {
    tasks: {
      build: { dependsOn: ["^build"], tags: [] },
      check: { tags: ["quality:light"] },
    },
  });
  writeFileSync(
    path.join(rootDir, "resources", "gitignore"),
    "node_modules/\ndist/\n",
  );
  writeFileSync(
    path.join(rootDir, "resources", "devcontainer", "base.Dockerfile"),
    "FROM node:24.0.0-bookworm-slim\n",
  );
  writeJson(path.join(rootDir, "resources", "devcontainer", "template.json"), {
    name: "placeholder",
    build: { dockerfile: "Dockerfile" },
    mounts: [],
  });

  const workspaceRoot: WorkspaceRoot = {
    sourceDir: "templates/root",
    resources: [
      { sourcePath: "resources/gitignore", targetPath: ".gitignore" },
    ],
    devcontainerBase: {
      dockerfileSourcePath: "resources/devcontainer/base.Dockerfile",
      templateSourcePath: "resources/devcontainer/template.json",
    },
  };

  // Singletons
  const singletonPackagesById = new Map<string, SingletonPackage>();
  for (const spec of scenario.singletons) {
    const pkgDir = path.join(trialDir, "templates", `sing-${spec.id}`);
    mkdirSync(path.join(pkgDir, "src"), { recursive: true });
    const manifest: Record<string, unknown> = {
      name: spec.refName,
      private: true,
      scripts: { build: "node build.ts" },
    };
    const depSection: Record<string, string> = {};
    for (const depId of spec.depIds) {
      depSection[singletonById.get(depId)!.refName] = "workspace:*";
    }
    if (spec.depField === "dependencies") {
      depSection.yaml = spec.usesCatalog ? "catalog:" : "^2.9.0";
    } else if (spec.usesCatalog) {
      manifest.dependencies = { yaml: "catalog:" };
    }
    if (Object.keys(depSection).length > 0) {
      manifest[spec.depField] = depSection;
    }
    writeJson(path.join(pkgDir, "package.json"), manifest);
    writeJson(path.join(pkgDir, "turbo.json"), {
      tasks: {
        build: {
          dependsOn: spec.depIds.map(
            (depId) => `${singletonById.get(depId)!.refName}#build`,
          ),
          tags: ["work:preparation"],
        },
        ...(spec.undeclaredId !== undefined
          ? {
              lint: {
                dependsOn: [
                  `${singletonById.get(spec.undeclaredId)!.refName}#lint`,
                ],
                tags: ["quality:light"],
              },
            }
          : {}),
      },
    });
    const sourceLines = [
      ...spec.depIds.map(
        (depId) =>
          `export const dep_${depId} = "${singletonById.get(depId)!.refName}";`,
      ),
      ...(spec.undeclaredId !== undefined
        ? [
            `export const undeclared = "${singletonById.get(spec.undeclaredId)!.refName}";`,
          ]
        : []),
      'export const ext = "yaml";',
      "",
    ];
    writeFileSync(path.join(pkgDir, "src", "index.ts"), sourceLines.join("\n"));

    singletonPackagesById.set(spec.id, {
      nodeId: spec.id,
      defaultName: spec.defaultName,
      defaultPath: spec.defaultPath,
      singleton: true,
      referencePackage: {
        sourceDir: `templates/sing-${spec.id}`,
        role: "shared-library",
        publishable: false,
      },
    });
  }

  // Business presets
  const presets: PresetDefinition[] = [];
  for (const spec of scenario.businessPresets) {
    const pkgDir = path.join(trialDir, "templates", spec.alias);
    mkdirSync(path.join(pkgDir, "src"), { recursive: true });
    const dependencies: Record<string, string> = {};
    if (spec.singletonDepId !== undefined) {
      dependencies[singletonById.get(spec.singletonDepId)!.refName] =
        "workspace:*";
    }
    if (spec.usesCatalog) {
      dependencies.yaml = "catalog:";
    }
    const scripts: Record<string, string> = { build: "node build.ts" };
    if (spec.hasDevScript) {
      scripts.dev = "node dev.ts";
    }
    const manifest: Record<string, unknown> = {
      name: `@vendor/${spec.alias}`,
      private: !spec.publishable,
      scripts,
      ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
      ...(spec.role === "cli-tool"
        ? {
            bin: spec.multiBin
              ? {
                  [`${spec.leafName}-a`]: "./dist/a.js",
                  [`${spec.leafName}-b`]: "./dist/b.js",
                }
              : { "ref-bin": "./dist/cli.js" },
          }
        : {}),
    };
    writeJson(path.join(pkgDir, "package.json"), manifest);
    writeJson(path.join(pkgDir, "turbo.json"), {
      tasks: {
        build: {
          dependsOn:
            spec.singletonDepId !== undefined
              ? [`${singletonById.get(spec.singletonDepId)!.refName}#build`]
              : [],
          tags: ["work:preparation"],
        },
      },
    });
    writeFileSync(
      path.join(pkgDir, "src", "index.ts"),
      `export const pkg = "${spec.alias}";\n`,
    );

    presets.push(
      definePreset({
        alias: spec.alias,
        title: spec.alias,
        description: `Generated ${spec.role}`,
        topology: "configurable-primary-package",
        nodes: [
          {
            nodeId: spec.alias,
            defaultName: spec.leafName,
            defaultPath: spec.pkgPath,
            referencePackage: {
              sourceDir: `templates/${spec.alias}`,
              role: spec.role,
              publishable: spec.publishable,
            },
          },
        ],
      }),
    );
  }

  if (scenario.includeFixedStack) {
    const apiDir = path.join(trialDir, "templates", "stack-api");
    mkdirSync(path.join(apiDir, "src"), { recursive: true });
    const apiDeps: Record<string, string> = {
      "@vendor/stack-db": "workspace:*",
    };
    if (scenario.fixedStackSingletonDepId !== undefined) {
      apiDeps[singletonById.get(scenario.fixedStackSingletonDepId)!.refName] =
        "workspace:*";
    }
    writeJson(path.join(apiDir, "package.json"), {
      name: "@vendor/stack-api",
      private: true,
      scripts: { build: "node build.ts" },
      dependencies: apiDeps,
    });
    writeJson(path.join(apiDir, "turbo.json"), {
      tasks: {
        build: {
          dependsOn: [
            "@vendor/stack-db#build",
            ...(scenario.fixedStackSingletonDepId !== undefined
              ? [
                  `${singletonById.get(scenario.fixedStackSingletonDepId)!.refName}#build`,
                ]
              : []),
          ],
          tags: ["work:preparation"],
        },
      },
    });
    writeFileSync(
      path.join(apiDir, "src", "index.ts"),
      'export const api = "@vendor/stack-db";\n',
    );

    const dbDir = path.join(trialDir, "templates", "stack-db");
    mkdirSync(path.join(dbDir, "src"), { recursive: true });
    writeJson(path.join(dbDir, "package.json"), {
      name: "@vendor/stack-db",
      private: true,
      scripts: { build: "node build.ts" },
    });
    writeJson(path.join(dbDir, "turbo.json"), {
      tasks: { build: { tags: ["work:preparation"] } },
    });
    writeFileSync(
      path.join(dbDir, "src", "index.ts"),
      "export const db = true;\n",
    );

    presets.push(
      definePreset({
        alias: "fixed-stack",
        title: "Fixed Stack",
        description: "Multi-node fixed preset",
        topology: "fixed",
        nodes: [
          {
            nodeId: "api",
            defaultName: "stack-api",
            defaultPath: "apps/stack-api",
            dependencyBindings: { "@vendor/stack-db": "db" },
            referencePackage: {
              sourceDir: "templates/stack-api",
              role: "runtime-service",
              publishable: false,
            },
          },
          {
            nodeId: "db",
            defaultName: "stack-db",
            defaultPath: "packages/stack-db",
            referencePackage: {
              sourceDir: "templates/stack-db",
              role: "node-library",
              publishable: false,
            },
          },
        ],
      }),
    );
  }

  return {
    workspaceRoot,
    singletonPackagesById,
    presets,
  };
}

function assertProjectionInvariants(
  projection: ProjectProjection,
  scenario: GeneratedScenario,
  context: string,
): void {
  const { blueprint, entries } = projection;
  const generatedPackageNames = new Set(
    blueprint.instances.map((instance) => instance.packageName),
  );
  const instancePaths = blueprint.instances.map((instance) => instance.path);
  const instancePathSet = new Set(instancePaths);
  const filesByPath = new Map(
    entries.map((entry) => [
      entry.path,
      new TextDecoder().decode(entry.content),
    ]),
  );

  // 1. Entry paths are normalized, unique, sorted, and free of file/directory prefix conflicts.
  for (let index = 0; index < entries.length; index += 1) {
    const filePath = entries[index]!.path;
    assert.equal(
      isNormalizedRelativePath(filePath),
      true,
      `Invalid path "${filePath}" (${context})`,
    );
    if (index > 0) {
      assert.equal(
        compareStrings(entries[index - 1]!.path, filePath) < 0,
        true,
        `Entries not strictly sorted at "${entries[index - 1]!.path}" vs "${filePath}" (${context})`,
      );
    }

    const segments = filePath.split("/");
    for (let prefixLen = 1; prefixLen < segments.length; prefixLen += 1) {
      const parentPrefix = segments.slice(0, prefixLen).join("/");
      assert.equal(
        filesByPath.has(parentPrefix),
        false,
        `File/directory prefix collision between "${parentPrefix}" and "${filePath}" (${context})`,
      );
    }

    // Strict ownership: every emitted file belongs either to one instance or solely to the root.
    const matchingOwners = instancePaths.filter(
      (pkgPath) => filePath === pkgPath || filePath.startsWith(`${pkgPath}/`),
    );
    assert.equal(
      matchingOwners.length <= 1,
      true,
      `File "${filePath}" matched multiple owners: ${matchingOwners.join(", ")} (${context})`,
    );
  }

  // 2. Every instance has a package.json and no orphan non-root package.json exists.
  for (const instance of blueprint.instances) {
    assert.equal(
      filesByPath.has(`${instance.path}/package.json`),
      true,
      `Missing package.json for instance "${instance.path}" (${context})`,
    );
  }
  for (const filePath of filesByPath.keys()) {
    if (filePath.endsWith("/package.json")) {
      const pkgDir = filePath.slice(0, -"/package.json".length);
      assert.equal(
        instancePathSet.has(pkgDir),
        true,
        `Unexpected subpackage manifest "${filePath}" without instance (${context})`,
      );
    }
  }

  // 3. Workspace policy catalog pruning and package globs cover all generated packages.
  const workspaceYaml = parseYaml(filesByPath.get("pnpm-workspace.yaml")!) as {
    readonly packages?: readonly string[];
    readonly catalog?: Readonly<Record<string, string>>;
    readonly overrides?: Readonly<Record<string, string>>;
  };
  const workspaceGlobs = new Set(workspaceYaml.packages ?? []);
  for (const instancePath of instancePaths) {
    const topDir = instancePath.split("/", 1)[0]!;
    assert.equal(
      workspaceGlobs.has(`${topDir}/*`),
      true,
      `Workspace globs missing "${topDir}/*" for "${instancePath}" (${context})`,
    );
  }
  assert.equal(
    Object.hasOwn(workspaceYaml.catalog ?? {}, "unused-pkg"),
    false,
    `Unused catalog entry leaked into pnpm-workspace.yaml (${context})`,
  );
  assert.equal(
    Object.hasOwn(workspaceYaml.overrides ?? {}, "unused-pkg>sub"),
    false,
    `Unused override leaked into pnpm-workspace.yaml (${context})`,
  );

  // 4. All workspace:* dependencies and task# refs resolve to generated packages; catalog refs exist.
  const manifestPaths = [
    "package.json",
    ...instancePaths.map((pkgPath) => `${pkgPath}/package.json`),
  ];
  const referencedCatalogDeps = new Set<string>();
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(filesByPath.get(manifestPath)!) as Record<
      string,
      unknown
    >;
    for (const field of depFields) {
      const section = manifest[field];
      if (typeof section !== "object" || section === null) {
        continue;
      }
      for (const [dep, spec] of Object.entries(
        section as Record<string, unknown>,
      )) {
        if (typeof spec !== "string") {
          continue;
        }
        if (spec.startsWith("workspace:")) {
          assert.equal(
            generatedPackageNames.has(dep),
            true,
            `Unresolved workspace dep "${dep}" in "${manifestPath}" (${context})`,
          );
        }
        if (spec === "catalog:") {
          referencedCatalogDeps.add(dep);
          assert.equal(
            Object.hasOwn(workspaceYaml.catalog ?? {}, dep),
            true,
            `Missing catalog entry "${dep}" referenced by "${manifestPath}" (${context})`,
          );
        }
      }
    }
  }
  for (const catalogDep of Object.keys(workspaceYaml.catalog ?? {})) {
    assert.equal(
      referencedCatalogDeps.has(catalogDep),
      true,
      `Unreferenced catalog entry "${catalogDep}" retained (${context})`,
    );
  }

  for (const turboPath of [
    "turbo.json",
    ...instancePaths.map((pkgPath) => `${pkgPath}/turbo.json`),
  ]) {
    const rawTurbo = filesByPath.get(turboPath);
    if (rawTurbo === undefined) {
      continue;
    }
    const turbo = JSON.parse(rawTurbo) as {
      readonly tasks?: Readonly<
        Record<string, { readonly dependsOn?: readonly string[] }>
      >;
    };
    for (const [taskName, task] of Object.entries(turbo.tasks ?? {})) {
      // Skip lint tasks on singletons when they deliberately hold an undeclared reference.
      const isUndeclaredLintCheck =
        taskName === "lint" && turboPath !== "turbo.json";
      for (const dep of task.dependsOn ?? []) {
        if (
          typeof dep !== "string" ||
          dep.startsWith("//#") ||
          dep.startsWith("^") ||
          !dep.includes("#")
        ) {
          continue;
        }
        const pkgPrefix = dep.slice(0, dep.indexOf("#"));
        if (!isUndeclaredLintCheck) {
          assert.equal(
            generatedPackageNames.has(pkgPrefix),
            true,
            `Unresolved task dep "${dep}" in "${turboPath}" (${context})`,
          );
        }
      }
    }
  }

  // 5. Explicit links are present as workspace:* dependencies on their consumers.
  for (const link of blueprint.links) {
    const consumerManifest = JSON.parse(
      filesByPath.get(`${link.consumerPath}/package.json`)!,
    ) as { readonly dependencies?: Readonly<Record<string, string>> };
    assert.equal(
      consumerManifest.dependencies?.[link.providerPackageName],
      "workspace:*",
      `Missing explicit link "${link.providerPackageName}" on "${link.consumerPath}" (${context})`,
    );
  }

  // 6. Undeclared singleton references inside singletons are never rewritten.
  const expectedScope = scenario.scope?.startsWith("@")
    ? scenario.scope.slice(1)
    : (scenario.scope ?? scenario.dir);
  for (const spec of scenario.singletons) {
    const srcText = filesByPath.get(`${spec.defaultPath}/src/index.ts`)!;
    for (const depId of spec.depIds) {
      assert.equal(
        srcText.includes(`"@${expectedScope}/sing-${depId}"`),
        true,
        `Declared singleton dep "${depId}" was not rewritten in "${spec.defaultPath}/src/index.ts" (${context})`,
      );
    }
    if (spec.undeclaredId !== undefined) {
      assert.equal(
        srcText.includes(`"@vendor/${spec.undeclaredId}"`),
        true,
        `Undeclared singleton ref "${spec.undeclaredId}" was wrongly rewritten in "${spec.defaultPath}/src/index.ts" (${context})`,
      );
      const singTurbo = JSON.parse(
        filesByPath.get(`${spec.defaultPath}/turbo.json`)!,
      ) as {
        readonly tasks: {
          readonly lint?: { readonly dependsOn?: readonly string[] };
        };
      };
      assert.deepStrictEqual(
        singTurbo.tasks.lint?.dependsOn,
        [`@vendor/${spec.undeclaredId}#lint`],
        `Undeclared singleton task dep was wrongly rewritten in "${spec.defaultPath}/turbo.json" (${context})`,
      );
    }
  }
}

void describe("Combinatorial property checks for planProject and buildProjectProjection", () => {
  void it("preserves dependency closure, path ownership, and order-independent semantics across seeded permutations", () => {
    const rng = createRng(propertySeed);
    const baseDir = mkdtempSync(path.join(tmpdir(), "template-prop-"));
    const workspacePolicy = validateWorkspacePolicy({
      catalog: {
        "@changesets/cli": "^3.2.0",
        turbo: "^2.11.17",
        yaml: "^2.9.0",
        "unused-pkg": "^9.9.9",
      },
      catalogs: {},
      overrides: {
        "yaml>sub": "^1.0.0",
        "unused-pkg>sub": "^1.0.0",
      },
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
    });

    try {
      for (let trial = 0; trial < trialCount; trial += 1) {
        const scenario = generateScenario(rng, trial);
        const context = `seed=0x${propertySeed.toString(16)} trial=${String(trial)} input=${JSON.stringify(scenario)}`;
        const trialDir = path.join(baseDir, `t-${String(trial)}`);

        try {
          const { workspaceRoot, singletonPackagesById, presets } =
            materializeScenarioFixtures(trialDir, scenario);
          const source = createWorkspaceSourceContext(trialDir);

          const baseSingletons = scenario.singletonOrder.map((id) =>
            singletonPackagesById.get(id)!,
          );
          const permutedSingletons = scenario.permutedSingletonOrder.map((id) =>
            singletonPackagesById.get(id)!,
          );

          const basePlan = planProject({
            cwd: trialDir,
            dir: scenario.dir,
            ...(scenario.scope === undefined ? {} : { scope: scenario.scope }),
            presetSpecs: scenario.presetSpecs,
            linkSpecs: scenario.legalLinks,
            source,
            workspaceRoot,
            singletonPackages: baseSingletons,
            presets,
            workspacePolicy,
          });
          assert.equal(basePlan.ok, true, `Base plan failed (${context})`);
          if (!basePlan.ok) {
            return;
          }

          const permutedPlan = planProject({
            cwd: trialDir,
            dir: scenario.dir,
            ...(scenario.scope === undefined ? {} : { scope: scenario.scope }),
            presetSpecs: scenario.permutedPresetSpecs,
            linkSpecs: scenario.permutedLegalLinks,
            source,
            workspaceRoot,
            singletonPackages: permutedSingletons,
            presets,
            workspacePolicy,
          });
          assert.equal(
            permutedPlan.ok,
            true,
            `Permuted plan failed (${context})`,
          );
          if (!permutedPlan.ok) {
            return;
          }

          assert.deepStrictEqual(
            normalizeBlueprint(permutedPlan.blueprint),
            normalizeBlueprint(basePlan.blueprint),
            `Normalized blueprint differed under permutation (${context})`,
          );

          const baseProjection = buildProjectProjection(basePlan.blueprint, {
            source,
            workspacePolicy,
          });
          const permutedProjection = buildProjectProjection(
            permutedPlan.blueprint,
            { source, workspacePolicy },
          );

          assertProjectionInvariants(baseProjection, scenario, context);
          assertProjectionInvariants(permutedProjection, scenario, context);

          assert.deepStrictEqual(
            permutedProjection.entries.map((entry) => ({
              path: entry.path,
              executable: entry.executable,
              content: new TextDecoder().decode(entry.content),
            })),
            baseProjection.entries.map((entry) => ({
              path: entry.path,
              executable: entry.executable,
              content: new TextDecoder().decode(entry.content),
            })),
            `Projected files differed under permutation (${context})`,
          );

          if (scenario.illegalLink !== undefined) {
            const rejectedPlan = planProject({
              cwd: trialDir,
              dir: scenario.dir,
              ...(scenario.scope === undefined
                ? {}
                : { scope: scenario.scope }),
              presetSpecs: scenario.presetSpecs,
              linkSpecs: [...scenario.legalLinks, scenario.illegalLink.spec],
              source,
              workspaceRoot,
              singletonPackages: baseSingletons,
              presets,
              workspacePolicy,
            });
            assert.equal(
              rejectedPlan.ok,
              false,
              `Illegal link ${scenario.illegalLink.spec} (${scenario.illegalLink.consumerRole} -> ${scenario.illegalLink.providerRole}) was accepted (${context})`,
            );
            if (!rejectedPlan.ok) {
              assert.equal(
                rejectedPlan.issues.some(
                  (issue) =>
                    issue.code === "UNSUPPORTED_LINK" &&
                    issue.message.includes(
                      `(${scenario.illegalLink!.consumerRole})`,
                    ) &&
                    issue.message.includes(
                      `(${scenario.illegalLink!.providerRole})`,
                    ),
                ),
                true,
                `Expected UNSUPPORTED_LINK for ${scenario.illegalLink.spec}, got ${JSON.stringify(rejectedPlan.issues)} (${context})`,
              );
            }
          }
        } catch (error: unknown) {
          throw new Error(`Combinatorial property failure (${context})`, {
            cause: error,
          });
        } finally {
          rmSync(trialDir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
