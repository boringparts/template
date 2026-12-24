import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const consumerEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
};

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = consumerEnv,
): string {
  return execFileSync(command, [...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readInstalledVersion(dependencyName: string): string {
  const manifestPath = path.join(
    packageRoot,
    "node_modules",
    dependencyName,
    "package.json",
  );
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.ok(
    typeof manifest === "object" &&
      manifest !== null &&
      "version" in manifest &&
      typeof manifest.version === "string",
    `Expected string version in ${manifestPath}`,
  );
  return manifest.version;
}

void describe("@boringparts/template distribution tarball and out-of-repo consumer installation", () => {
  let tempRoot = "";
  let tarballPath = "";
  let unpackDir = "";
  let consumerDir = "";
  let runtimeCwd = "";

  before(() => {
    assert.equal(process.versions.node, "24.0.0");

    tempRoot = mkdtempSync(path.join(tmpdir(), "template-dist-test-"));
    const packDir = path.join(tempRoot, "packed");
    unpackDir = path.join(tempRoot, "unpacked");
    consumerDir = path.join(tempRoot, "consumer");
    runtimeCwd = path.join(tempRoot, "unrelated-cwd");

    const packStdout = runExec(
      "pnpm",
      ["pack", "--pack-destination", packDir],
      packageRoot,
    ).trim();
    tarballPath = packStdout.split(/\r?\n/u).at(-1)!;
    assert.ok(
      existsSync(tarballPath),
      `Packed tarball missing: ${tarballPath}`,
    );

    mkdirSync(unpackDir, { recursive: true });
    runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);

    const typescriptVersion = readInstalledVersion("typescript-7");
    const nodeTypesVersion = readInstalledVersion("@types/node");
    assert.ok(
      nodeTypesVersion.startsWith("24.0."),
      `Expected Node 24.0.x @types/node line, got ${nodeTypesVersion}`,
    );

    // Install the packed tarball plus minimal compiler devDependencies in an isolated consumer.
    mkdirSync(consumerDir, { recursive: true });
    mkdirSync(runtimeCwd, { recursive: true });
    writeFileSync(
      path.join(consumerDir, "package.json"),
      `${JSON.stringify(
        {
          name: "out-of-repo-consumer",
          private: true,
          type: "module",
        },
        null,
        2,
      )}\n`,
    );
    runExec(
      "pnpm",
      [
        "add",
        "--config.engine-strict=true",
        "--config.ignore-scripts=false",
        "--prefer-offline",
        tarballPath,
      ],
      consumerDir,
    );
    runExec(
      "pnpm",
      [
        "add",
        "-D",
        "--config.engine-strict=true",
        "--config.ignore-scripts=false",
        "--prefer-offline",
        `typescript@${typescriptVersion}`,
        `@types/node@${nodeTypesVersion}`,
      ],
      consumerDir,
    );
  });

  after(() => {
    if (tempRoot !== "") {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it("packs pure JS + d.ts under Node 24.0.0 with yaml-only runtime dependency and positive public contract", () => {
    const tarballSize = statSync(tarballPath).size;
    assert.ok(
      tarballSize > 0 && tarballSize < 512 * 1024,
      `Expected lightweight tarball (< 512 KiB), got ${String(tarballSize)} bytes`,
    );

    const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
      .split(/\r?\n/u)
      .filter(Boolean);

    assert.ok(entries.includes("package/dist/index.js"));
    assert.ok(entries.includes("package/dist/index.d.ts"));
    for (const entry of entries) {
      assert.equal(
        entry.startsWith("package/templates/"),
        false,
        `Unexpected templates entry: ${entry}`,
      );
      assert.equal(
        entry.startsWith("package/src/"),
        false,
        `Unexpected src entry: ${entry}`,
      );
      assert.equal(
        entry.endsWith(".tgz"),
        false,
        `Unexpected nested tarball: ${entry}`,
      );
      assert.equal(
        entry.includes("node_modules/"),
        false,
        `Unexpected node_modules entry: ${entry}`,
      );
      assert.equal(
        entry.endsWith(".tsbuildinfo"),
        false,
        `Unexpected tsbuildinfo entry: ${entry}`,
      );
    }

    const sourceManifest: unknown = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    );
    assert.ok(
      typeof sourceManifest === "object" &&
        sourceManifest !== null &&
        "version" in sourceManifest &&
        typeof sourceManifest.version === "string",
    );
    const packedManifest = JSON.parse(
      readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
    ) as {
      readonly name: string;
      readonly version: string;
      readonly private: boolean;
      readonly bin?: unknown;
      readonly engines?: { readonly node?: string };
      readonly dependencies: Record<string, string>;
      readonly exports: Record<string, unknown>;
    };
    assert.equal(packedManifest.name, "@boringparts/template");
    assert.equal(packedManifest.version, sourceManifest.version);
    assert.equal(packedManifest.private, false);
    assert.equal(packedManifest.bin, undefined);
    assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
    assert.deepStrictEqual(Object.keys(packedManifest.dependencies), ["yaml"]);
    assert.ok(
      !packedManifest.dependencies.yaml!.startsWith("catalog:") &&
        !packedManifest.dependencies.yaml!.startsWith("workspace:"),
    );
    assert.deepStrictEqual(packedManifest.exports, {
      ".": {
        types: "./dist/index.d.ts",
        default: "./dist/index.js",
      },
      "./package.json": "./package.json",
    });
  });

  void it("compiles a standalone strict TypeScript consumer with skipLibCheck disabled", () => {
    // exactOptionalPropertyTypes is omitted here because @types/node 24.0.15 fails
    // TS2320 in https.d.ts (AgentOptions) when skipLibCheck is false.
    writeFileSync(
      path.join(consumerDir, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noUncheckedIndexedAccess: true,
            verbatimModuleSyntax: true,
            skipLibCheck: false,
            noEmit: true,
            module: "nodenext",
            moduleResolution: "nodenext",
            target: "es2024",
            lib: ["es2024"],
            types: ["node"],
          },
          include: ["consumer.ts"],
        },
        null,
        2,
      )}\n`,
    );

    writeFileSync(
      path.join(consumerDir, "consumer.ts"),
      `import {
  bindTemplateCatalog,
  buildProjectProjection,
  canLinkRoles,
  createPackagedSourceContext,
  createWorkspaceSourceContext,
  definePreset,
  planProject,
  readPnpmWorkspaceCatalog,
  summarizePresets,
  validateWorkspacePolicy,
  writeProjectProjection,
  writeTemplateSnapshot,
  type BoundTemplateCatalog,
  type MaterializeResult,
  type PackageRole,
  type PackagedSourceContext,
  type PlanProjectResult,
  type PnpmWorkspaceCatalog,
  type PresetDefinition,
  type PresetSummary,
  type ProjectBlueprint,
  type ProjectProjection,
  type SingletonPackage,
  type SourceContext,
  type TemplateCatalog,
  type TemplateSnapshot,
  type WorkspacePolicy,
  type WorkspaceRoot,
} from "@boringparts/template";

export function verifyPublicApiTypes(
  sourceDir: string,
  snapshotDir: string,
  workspaceYamlPath: string,
  targetParentDir: string,
): {
  readonly summaries: readonly PresetSummary[];
  readonly blueprint: ProjectBlueprint;
  readonly projection: ProjectProjection;
  readonly materialized: MaterializeResult;
  readonly snapshot: TemplateSnapshot;
} {
  const workspaceSource: SourceContext = createWorkspaceSourceContext(sourceDir);
  const catalogEntries: PnpmWorkspaceCatalog =
    readPnpmWorkspaceCatalog(workspaceYamlPath);
  const workspacePolicy: WorkspacePolicy = validateWorkspacePolicy({
    ...catalogEntries,
    nodeLinker: "isolated",
    preferSymlinkedExecutables: true,
    shellEmulator: true,
    autoInstallPeers: false,
    injectWorkspacePackages: false,
    dedupeInjectedDeps: false,
    minimumReleaseAge: 1440,
    minimumReleaseAgeStrict: true,
  });

  const workspaceRoot: WorkspaceRoot = { sourceDir: "root" };
  const singletonPackages: readonly SingletonPackage[] = [
    {
      nodeId: "tooling",
      defaultName: "tooling",
      defaultPath: "packages/tooling",
      singleton: true,
      referencePackage: {
        sourceDir: "tooling",
        role: "shared-library",
        publishable: false,
      },
    },
  ];
  const role: PackageRole = "cli-tool";
  const presets: readonly PresetDefinition[] = [
    definePreset({
      alias: "app",
      title: "App",
      description: "CLI app",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "app",
          defaultName: "app",
          defaultPath: "packages/app",
          referencePackage: {
            sourceDir: "app",
            role,
            publishable: false,
          },
        },
      ],
    }),
  ];

  const allowed: boolean = canLinkRoles(role, "shared-library");
  if (!allowed) {
    throw new Error("Expected cli-tool to link shared-library");
  }

  const catalog: TemplateCatalog = {
    source: workspaceSource,
    workspaceRoot,
    singletonPackages,
    presets,
    workspacePolicy,
  };
  const bound: BoundTemplateCatalog = bindTemplateCatalog(catalog);
  const snapshot: TemplateSnapshot = bound.writeTemplateSnapshot(snapshotDir);
  const directSnapshot: TemplateSnapshot = writeTemplateSnapshot(
    snapshotDir,
    catalog,
  );
  const packagedSource: PackagedSourceContext = createPackagedSourceContext(
    directSnapshot.targetDir,
  );
  const packagedPolicy: WorkspacePolicy = packagedSource.readWorkspacePolicy();

  const summaries: readonly PresetSummary[] = summarizePresets(presets);
  const planned: PlanProjectResult = planProject({
    cwd: targetParentDir,
    dir: "demo-ws",
    presetSpecs: ["app:my-bin"],
    source: packagedSource,
    workspaceRoot,
    singletonPackages,
    presets,
    workspacePolicy: packagedPolicy,
  });
  if (!planned.ok) {
    throw new Error(planned.issues.map((issue) => issue.message).join("; "));
  }
  const blueprint: ProjectBlueprint = planned.blueprint;
  const projection: ProjectProjection = buildProjectProjection(blueprint, {
    source: packagedSource,
    workspacePolicy: packagedPolicy,
  });
  const materialized: MaterializeResult = writeProjectProjection(projection);

  return {
    summaries,
    blueprint,
    projection,
    materialized,
    snapshot: snapshot.workspacePolicyPath ? snapshot : directSnapshot,
  };
}
`,
    );

    const tscBin = path.join(
      consumerDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "tsc.cmd" : "tsc",
    );
    const tscOutput = runExec(
      tscBin,
      ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"],
      consumerDir,
    );
    assert.equal(tscOutput.trim(), "");
  });

  void it("runs isolated single-package and Git monorepo snapshot consumers under Node 24.0.0 with disjoint cwd, source, snapshot, and target", () => {
    const singleSourceDir = path.join(tempRoot, "single-source");
    const singleTargetParent = path.join(tempRoot, "single-target");
    const monoSourceDir = path.join(tempRoot, "mono-source");
    const monoSnapshotDir = path.join(tempRoot, "mono-snapshot");
    const monoTargetParent = path.join(tempRoot, "mono-target");

    const consumerScriptPath = path.join(consumerDir, "consumer.mjs");
    writeFileSync(
      consumerScriptPath,
      `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  bindTemplateCatalog,
  buildProjectProjection,
  createPackagedSourceContext,
  createWorkspaceSourceContext,
  definePreset,
  planProject,
  readPnpmWorkspaceCatalog,
  summarizePresets,
  validateWorkspacePolicy,
  writeProjectProjection,
  writeTemplateSnapshot,
} from "@boringparts/template";

assert.equal(process.versions.node, "24.0.0");

const runtimeCwd = ${JSON.stringify(runtimeCwd)};
const singleSourceDir = ${JSON.stringify(singleSourceDir)};
const singleTargetParent = ${JSON.stringify(singleTargetParent)};
const monoSourceDir = ${JSON.stringify(monoSourceDir)};
const monoSnapshotDir = ${JSON.stringify(monoSnapshotDir)};
const monoTargetParent = ${JSON.stringify(monoTargetParent)};
const consumerDir = ${JSON.stringify(consumerDir)};

assert.equal(process.cwd(), runtimeCwd);
const isolatedDirs = [
  runtimeCwd,
  consumerDir,
  singleSourceDir,
  singleTargetParent,
  monoSourceDir,
  monoSnapshotDir,
  monoTargetParent,
];
assert.equal(new Set(isolatedDirs).size, isolatedDirs.length);

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, \`\${JSON.stringify(value, null, 2)}\\n\`);
}

function createCommonTemplates(baseDir, useCatalogVersions) {
  const rootTpl = path.join(baseDir, "root");
  mkdirSync(path.join(rootTpl, "resources"), { recursive: true });
  writeJson(path.join(rootTpl, "package.json"), {
    name: "synth-root",
    private: true,
    scripts: { lint: "oxlint ." },
    devDependencies: {
      "synth-tooling": "workspace:*",
      turbo: useCatalogVersions ? "catalog:" : "^2.11.13",
    },
    devEngines: { runtime: { name: "node", version: "24.0.0" } },
    packageManager: "pnpm@12.25.1",
  });
  writeJson(path.join(rootTpl, "turbo.json"), {
    tasks: { lint: { tags: ["quality:light"] } },
  });
  writeFileSync(
    path.join(rootTpl, "resources", "gitignore"),
    "node_modules/\\ndist/\\n",
  );
  writeFileSync(
    path.join(rootTpl, "resources", "base.Dockerfile"),
    "FROM node:24.0.0-bookworm-slim\\n",
  );
  writeJson(path.join(rootTpl, "resources", "tpl.json"), {
    name: "x",
    mounts: [],
  });

  const toolingTpl = path.join(baseDir, "tooling");
  mkdirSync(toolingTpl, { recursive: true });
  writeJson(path.join(toolingTpl, "package.json"), {
    name: "synth-tooling",
    private: true,
    exports: { "./base.json": "./base.json" },
  });
  writeJson(path.join(toolingTpl, "base.json"), {
    compilerOptions: { strict: true },
  });

  const appTpl = path.join(baseDir, "app");
  mkdirSync(path.join(appTpl, "bin"), { recursive: true });
  writeJson(path.join(appTpl, "package.json"), {
    name: "synth-app",
    bin: { "ref-app": "./bin/run.sh" },
    dependencies: { yaml: useCatalogVersions ? "catalog:" : "^2.9.0" },
    devDependencies: {
      "synth-tooling": "workspace:*",
      ...(useCatalogVersions ? { "@types/node": "catalog:node-24" } : {}),
    },
  });
  writeFileSync(path.join(appTpl, "bin", "run.sh"), "#!/bin/sh\\necho hi\\n");
  chmodSync(path.join(appTpl, "bin", "run.sh"), 0o755);

  return {
    workspaceRoot: {
      sourceDir: "root",
      resources: [{ sourcePath: "resources/gitignore", targetPath: ".gitignore" }],
      devcontainerBase: {
        dockerfileSourcePath: "resources/base.Dockerfile",
        templateSourcePath: "resources/tpl.json",
      },
    },
    singletonPackages: [
      {
        nodeId: "tooling",
        defaultName: "tooling",
        defaultPath: "packages/tooling",
        singleton: true,
        referencePackage: {
          sourceDir: "tooling",
          role: "shared-library",
          publishable: false,
        },
      },
    ],
    presets: [
      definePreset({
        alias: "app",
        title: "App",
        description: "CLI app",
        topology: "configurable-primary-package",
        nodes: [
          {
            nodeId: "app",
            defaultName: "app",
            defaultPath: "packages/app",
            referencePackage: {
              sourceDir: "app",
              role: "cli-tool",
              publishable: false,
            },
          },
        ],
      }),
    ],
  };
}

// 1. Plain single-package consumer (no Git, no pnpm-workspace.yaml).
const singleAssets = createCommonTemplates(singleSourceDir, false);
const singlePolicy = validateWorkspacePolicy({
  nodeLinker: "isolated",
  preferSymlinkedExecutables: true,
  shellEmulator: true,
  autoInstallPeers: false,
  injectWorkspacePackages: false,
  dedupeInjectedDeps: false,
  minimumReleaseAge: 1440,
  minimumReleaseAgeStrict: true,
});
mkdirSync(singleTargetParent, { recursive: true });
assert.equal(summarizePresets(singleAssets.presets)[0]?.name, "app");

const boundSingle = bindTemplateCatalog({
  source: createWorkspaceSourceContext(singleSourceDir),
  ...singleAssets,
  workspacePolicy: singlePolicy,
});
const singlePlan = boundSingle.planProject({
  cwd: singleTargetParent,
  dir: "demo-single",
  presetSpecs: ["app:my-bin"],
});
assert.equal(singlePlan.ok, true);
const singleProjection = boundSingle.buildProjectProjection(singlePlan.blueprint);
const singleWorkspaceEntry = singleProjection.entries.find(
  (entry) => entry.path === "pnpm-workspace.yaml",
);
assert.ok(singleWorkspaceEntry);
const singleWsText = new TextDecoder().decode(singleWorkspaceEntry.content);
assert.equal(singleWsText.includes("catalog:"), false);
assert.equal(singleWsText.includes("catalogs:"), false);
assert.ok(
  singleWsText.includes("nodeLinker: isolated\\n\\npreferSymlinkedExecutables: true"),
);
assert.deepStrictEqual(boundSingle.writeProjectProjection(singleProjection), {
  ok: true,
});
assert.equal(boundSingle.writeProjectProjection(singleProjection).ok, false);
const singleTargetDir = path.join(singleTargetParent, "demo-single");
assert.notEqual(
  statSync(path.join(singleTargetDir, "packages/my-bin/bin/run.sh")).mode & 0o111,
  0,
);
const singlePkgJson = JSON.parse(
  readFileSync(path.join(singleTargetDir, "packages/my-bin/package.json"), "utf8"),
);
assert.deepStrictEqual(singlePkgJson.bin, { "my-bin": "./bin/run.sh" });
assert.equal(
  singlePkgJson.devDependencies["@demo-single/tooling"],
  "workspace:*",
);

// 2. Git-managed monorepo consumer with snapshot export and offline packaged context.
const monoAssets = createCommonTemplates(monoSourceDir, true);
execFileSync("git", ["init"], { cwd: monoSourceDir, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Test"], {
  cwd: monoSourceDir,
  stdio: "ignore",
});
execFileSync("git", ["config", "user.email", "test@example.com"], {
  cwd: monoSourceDir,
  stdio: "ignore",
});
writeFileSync(path.join(monoSourceDir, ".gitignore"), "dist/\\n*.dirty\\n");
writeFileSync(
  path.join(monoSourceDir, "pnpm-workspace.yaml"),
  [
    "packages:",
    "  - packages/*",
    "catalog:",
    "  turbo: ^2.11.13",
    "  yaml: ^2.9.0",
    "  unused-dep: ^9.9.9",
    "catalogs:",
    "  node-24:",
    '    "@types/node": ~24.0.0',
    "  unused-named:",
    "    foo: ^1.0.0",
    "overrides:",
    '  "yaml>sub": "^1.2.3"',
    '  "unused-dep>bar": "^2.0.0"',
    "",
  ].join("\\n"),
);
mkdirSync(path.join(monoSourceDir, "app", "dist"), { recursive: true });
writeFileSync(path.join(monoSourceDir, "app", "dist", "stale.js"), "dirty\\n");
writeFileSync(path.join(monoSourceDir, "app", "temp.dirty"), "dirty\\n");
execFileSync("git", ["add", "."], { cwd: monoSourceDir, stdio: "ignore" });
execFileSync("git", ["commit", "-m", "fixture"], {
  cwd: monoSourceDir,
  stdio: "ignore",
});

const hostCatalog = readPnpmWorkspaceCatalog(
  path.join(monoSourceDir, "pnpm-workspace.yaml"),
);
const monoPolicy = validateWorkspacePolicy({
  ...hostCatalog,
  nodeLinker: "isolated",
  preferSymlinkedExecutables: true,
  shellEmulator: true,
  autoInstallPeers: false,
  injectWorkspacePackages: false,
  dedupeInjectedDeps: false,
  minimumReleaseAge: 1440,
  minimumReleaseAgeStrict: true,
});
const snapshot = writeTemplateSnapshot(monoSnapshotDir, {
  source: createWorkspaceSourceContext(monoSourceDir),
  ...monoAssets,
  workspacePolicy: monoPolicy,
});
assert.equal(existsSync(snapshot.workspacePolicyPath), true);
assert.deepStrictEqual(snapshot.sourceDirs, ["app", "root", "tooling"]);

// Delete original template source before running purely from the packaged snapshot.
rmSync(monoSourceDir, { recursive: true, force: true });
const packagedSource = createPackagedSourceContext(monoSnapshotDir);
const packagedPolicy = packagedSource.readWorkspacePolicy();
mkdirSync(monoTargetParent, { recursive: true });

const monoPlan = planProject({
  cwd: monoTargetParent,
  dir: "demo-mono",
  presetSpecs: ["app:myctl"],
  source: packagedSource,
  ...monoAssets,
  workspacePolicy: packagedPolicy,
});
assert.equal(monoPlan.ok, true);
const monoProjection = buildProjectProjection(monoPlan.blueprint, {
  source: packagedSource,
  workspacePolicy: packagedPolicy,
});
const monoPaths = monoProjection.entries.map((entry) => entry.path);
assert.equal(monoPaths.includes("packages/myctl/dist/stale.js"), false);
assert.equal(monoPaths.includes("packages/myctl/temp.dirty"), false);

assert.deepStrictEqual(writeProjectProjection(monoProjection), { ok: true });
const monoTargetDir = path.join(monoTargetParent, "demo-mono");
assert.notEqual(
  statSync(path.join(monoTargetDir, "packages/myctl/bin/run.sh")).mode & 0o111,
  0,
);
const monoPkgJson = JSON.parse(
  readFileSync(path.join(monoTargetDir, "packages/myctl/package.json"), "utf8"),
);
assert.deepStrictEqual(monoPkgJson.bin, { myctl: "./bin/run.sh" });
assert.equal(
  monoPkgJson.devDependencies["@demo-mono/tooling"],
  "workspace:*",
);
assert.deepStrictEqual(
  readPnpmWorkspaceCatalog(path.join(monoTargetDir, "pnpm-workspace.yaml")),
  {
    catalog: { turbo: "^2.11.13", yaml: "^2.9.0" },
    catalogs: { "node-24": { "@types/node": "~24.0.0" } },
    overrides: { "yaml>sub": "^1.2.3" },
  },
);

assert.deepStrictEqual(readdirSync(runtimeCwd), []);
`,
    );

    runExec(process.execPath, [consumerScriptPath], runtimeCwd);
  });
});
