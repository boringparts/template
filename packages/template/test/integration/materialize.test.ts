import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildProjectProjection,
  createWorkspaceSourceContext,
  definePreset,
  planProject,
  ProjectValidationError,
  validateWorkspacePolicy,
  writeProjectProjection,
  type PresetDefinition,
  type ProjectBlueprint,
  type WorkspacePolicy,
  type WorkspaceRoot,
} from "../../src/index.ts";

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createPolicy(): WorkspacePolicy {
  return validateWorkspacePolicy({
    nodeLinker: "isolated",
    preferSymlinkedExecutables: true,
    shellEmulator: true,
    autoInstallPeers: false,
    injectWorkspacePackages: false,
    dedupeInjectedDeps: false,
    minimumReleaseAge: 1440,
    minimumReleaseAgeStrict: true,
  });
}

function createBaseFixture(hostDir: string): {
  readonly rootDir: string;
  readonly cliDir: string;
  readonly workspaceRoot: WorkspaceRoot;
  readonly presets: readonly PresetDefinition[];
} {
  const rootDir = path.join(hostDir, "templates", "root");
  const cliDir = path.join(hostDir, "templates", "cli");
  mkdirSync(path.join(rootDir, "resources", "devcontainer"), {
    recursive: true,
  });
  mkdirSync(path.join(cliDir, "bin"), { recursive: true });

  writeJson(path.join(rootDir, "package.json"), {
    name: "fixture-root",
    private: true,
    scripts: { check: "node scripts/check.ts" },
    devDependencies: { turbo: "^2.11.13" },
    devEngines: { runtime: { name: "node", version: "24.0.0" } },
    packageManager: "pnpm@12.25.1",
  });
  writeJson(path.join(rootDir, "turbo.json"), {
    tasks: { lint: { tags: ["quality:light"] } },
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
  writeFileSync(path.join(rootDir, "README.md"), "hello\n");

  writeJson(path.join(cliDir, "package.json"), {
    name: "fixture-cli",
    private: true,
    bin: { "fixture-cli": "./bin/run.sh" },
  });
  const runShPath = path.join(cliDir, "bin", "run.sh");
  writeFileSync(runShPath, "#!/bin/sh\necho ok\n");
  chmodSync(runShPath, 0o755);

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

  const presets: readonly PresetDefinition[] = [
    definePreset({
      alias: "cli",
      title: "CLI",
      description: "CLI fixture preset",
      topology: "configurable-primary-package",
      nodes: [
        {
          nodeId: "cli",
          defaultName: "my-bin",
          defaultPath: "packages/my-bin",
          referencePackage: {
            sourceDir: "templates/cli",
            role: "cli-tool",
            publishable: false,
          },
        },
      ],
    }),
  ];

  return { rootDir, cliDir, workspaceRoot, presets };
}

void describe("Projection ancestor path preflight and writeProjectProjection recovery", () => {
  void it("rejects file and directory ancestor conflicts during synthesis without writing to disk while allowing adjacent paths", () => {
    const hostDir = mkdtempSync(path.join(tmpdir(), "template-synth-prefix-"));
    try {
      const workspacePolicy = createPolicy();

      // 1. Root regular file "packages" vs subpackage "packages/my-bin".
      const rootConflictDir = path.join(hostDir, "case-root-file");
      const rootConflict = createBaseFixture(rootConflictDir);
      writeFileSync(path.join(rootConflict.rootDir, "packages"), "not-a-dir\n");
      const rootConflictSource = createWorkspaceSourceContext(rootConflictDir);
      const rootConflictTarget = path.join(hostDir, "out-root-file");
      const rootConflictPlan = planProject({
        cwd: hostDir,
        dir: "out-root-file",
        presetSpecs: ["cli:my-bin"],
        source: rootConflictSource,
        workspaceRoot: rootConflict.workspaceRoot,
        presets: rootConflict.presets,
        workspacePolicy,
      });
      assert.equal(rootConflictPlan.ok, true);
      if (rootConflictPlan.ok) {
        assert.throws(
          () =>
            buildProjectProjection(rootConflictPlan.blueprint, {
              source: rootConflictSource,
              workspacePolicy,
            }),
          (error: unknown) =>
            error instanceof ProjectValidationError &&
            error.issues.some(
              (issue) =>
                issue.code === "DIRECTORY_OWNERSHIP_VIOLATION" &&
                issue.message.includes("packages") &&
                issue.message.includes("packages/my-bin"),
            ),
        );
      }
      assert.equal(existsSync(rootConflictTarget), false);

      // 2. Root regular file ".vscode" vs synthesized ".vscode/settings.json".
      const synthConflictDir = path.join(hostDir, "case-synth-file");
      const synthConflict = createBaseFixture(synthConflictDir);
      writeFileSync(path.join(synthConflict.rootDir, ".vscode"), "collision\n");
      const synthConflictSource =
        createWorkspaceSourceContext(synthConflictDir);
      const synthConflictTarget = path.join(hostDir, "out-synth-file");
      const synthConflictPlan = planProject({
        cwd: hostDir,
        dir: "out-synth-file",
        presetSpecs: ["cli:my-bin"],
        source: synthConflictSource,
        workspaceRoot: synthConflict.workspaceRoot,
        presets: synthConflict.presets,
        workspacePolicy,
      });
      assert.equal(synthConflictPlan.ok, true);
      if (synthConflictPlan.ok) {
        assert.throws(
          () =>
            buildProjectProjection(synthConflictPlan.blueprint, {
              source: synthConflictSource,
              workspacePolicy,
            }),
          (error: unknown) =>
            error instanceof ProjectValidationError &&
            error.issues.some(
              (issue) =>
                issue.code === "DIRECTORY_OWNERSHIP_VIOLATION" &&
                issue.message.includes(".vscode"),
            ),
        );
      }
      assert.equal(existsSync(synthConflictTarget), false);

      // 3. Subpackage regular file "src" vs subpackage resource "src/index.ts".
      const subConflictDir = path.join(hostDir, "case-sub-file");
      const subConflict = createBaseFixture(subConflictDir);
      writeFileSync(path.join(subConflict.cliDir, "src"), "file-not-dir\n");
      mkdirSync(path.join(subConflict.cliDir, "resources"), {
        recursive: true,
      });
      writeFileSync(
        path.join(subConflict.cliDir, "resources", "index.ts"),
        "export const ok = true;\n",
      );
      const subConflictPresets: readonly PresetDefinition[] = [
        definePreset({
          alias: "cli",
          title: "CLI",
          description: "CLI with conflicting subpackage resource",
          topology: "configurable-primary-package",
          nodes: [
            {
              nodeId: "cli",
              defaultName: "my-bin",
              defaultPath: "packages/my-bin",
              referencePackage: {
                sourceDir: "templates/cli",
                role: "cli-tool",
                publishable: false,
                resources: [
                  {
                    sourcePath: "resources/index.ts",
                    targetPath: "src/index.ts",
                  },
                ],
              },
            },
          ],
        }),
      ];
      const subConflictSource = createWorkspaceSourceContext(subConflictDir);
      const subConflictTarget = path.join(hostDir, "out-sub-file");
      const subConflictPlan = planProject({
        cwd: hostDir,
        dir: "out-sub-file",
        presetSpecs: ["cli:my-bin"],
        source: subConflictSource,
        workspaceRoot: subConflict.workspaceRoot,
        presets: subConflictPresets,
        workspacePolicy,
      });
      assert.equal(subConflictPlan.ok, true);
      if (subConflictPlan.ok) {
        assert.throws(
          () =>
            buildProjectProjection(subConflictPlan.blueprint, {
              source: subConflictSource,
              workspacePolicy,
            }),
          (error: unknown) =>
            error instanceof ProjectValidationError &&
            error.issues.some(
              (issue) =>
                issue.code === "DIRECTORY_OWNERSHIP_VIOLATION" &&
                issue.message.includes("packages/my-bin/src") &&
                issue.message.includes("packages/my-bin/src/index.ts"),
            ),
        );
      }
      assert.equal(existsSync(subConflictTarget), false);

      // 4. Direct buildProjectProjection call with root resource "packages" vs subpackage "packages/my-bin".
      const directDir = path.join(hostDir, "case-direct");
      const direct = createBaseFixture(directDir);
      const directSource = createWorkspaceSourceContext(directDir);
      const directBlueprint: ProjectBlueprint = {
        targetDir: path.join(hostDir, "out-direct"),
        repositoryName: "out-direct",
        scope: "out-direct",
        workspaceRoot: {
          ...direct.workspaceRoot,
          resources: [
            ...(direct.workspaceRoot.resources ?? []),
            { sourcePath: "resources/gitignore", targetPath: "packages" },
          ],
        },
        instances: [
          {
            presetAlias: "cli",
            nodeId: "cli",
            leafName: "my-bin",
            packageName: "@out-direct/my-bin",
            path: "packages/my-bin",
            singleton: false,
            referencePackage: direct.presets[0]!.nodes[0]!.referencePackage,
            dependencyBindings: new Map([
              ["fixture-cli", "@out-direct/my-bin"],
            ]),
            linkedProviders: [],
          },
        ],
        links: [],
      };
      assert.throws(
        () =>
          buildProjectProjection(directBlueprint, {
            source: directSource,
            workspacePolicy,
          }),
        (error: unknown) =>
          error instanceof ProjectValidationError &&
          error.issues.some(
            (issue) =>
              issue.code === "DIRECTORY_OWNERSHIP_VIOLATION" &&
              issue.message.includes("packages") &&
              issue.message.includes("packages/my-bin"),
          ),
      );
      assert.equal(existsSync(directBlueprint.targetDir), false);

      // 5. Valid adjacent paths synthesize and materialize cleanly.
      const adjacentDir = path.join(hostDir, "case-adjacent");
      const adjacent = createBaseFixture(adjacentDir);
      writeFileSync(path.join(adjacent.rootDir, "packages-extra"), "extra\n");
      mkdirSync(path.join(adjacent.rootDir, "packages"), { recursive: true });
      writeFileSync(
        path.join(adjacent.rootDir, "packages", "README.md"),
        "packages index\n",
      );
      mkdirSync(path.join(adjacent.cliDir, "src"), { recursive: true });
      writeFileSync(
        path.join(adjacent.cliDir, "src", "index.ts"),
        "export const a = 1;\n",
      );
      writeFileSync(
        path.join(adjacent.cliDir, "src", "helper.ts"),
        "export const b = 2;\n",
      );
      const adjacentSource = createWorkspaceSourceContext(adjacentDir);
      const adjacentPlan = planProject({
        cwd: hostDir,
        dir: "out-adjacent",
        presetSpecs: ["cli:my-bin"],
        source: adjacentSource,
        workspaceRoot: adjacent.workspaceRoot,
        presets: adjacent.presets,
        workspacePolicy,
      });
      assert.equal(adjacentPlan.ok, true);
      if (adjacentPlan.ok) {
        const projection = buildProjectProjection(adjacentPlan.blueprint, {
          source: adjacentSource,
          workspacePolicy,
        });
        assert.deepStrictEqual(writeProjectProjection(projection), {
          ok: true,
        });
        assert.equal(
          readFileSync(
            path.join(hostDir, "out-adjacent", "packages-extra"),
            "utf8",
          ),
          "extra\n",
        );
        assert.equal(
          readFileSync(
            path.join(hostDir, "out-adjacent", "packages", "README.md"),
            "utf8",
          ),
          "packages index\n",
        );
        assert.equal(
          readFileSync(
            path.join(
              hostDir,
              "out-adjacent",
              "packages",
              "my-bin",
              "src",
              "helper.ts",
            ),
            "utf8",
          ),
          "export const b = 2;\n",
        );
      }
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  void it("rolls back created files and directories on mid-write I/O failure so absent and empty targets can be retried cleanly", () => {
    const hostDir = mkdtempSync(path.join(tmpdir(), "template-io-retry-"));
    try {
      const workspacePolicy = createPolicy();
      const fixture = createBaseFixture(hostDir);
      const longFileName = `zzz-${"a".repeat(300)}`;
      const longRelPath = `packages/my-bin/${longFileName}`;

      const buildCurrentProjection = (dir: string) => {
        const source = createWorkspaceSourceContext(hostDir);
        const planned = planProject({
          cwd: hostDir,
          dir,
          presetSpecs: ["cli:my-bin"],
          source,
          workspaceRoot: fixture.workspaceRoot,
          presets: fixture.presets,
          workspacePolicy,
        });
        assert.equal(planned.ok, true);
        if (!planned.ok) {
          throw new Error("Expected valid plan");
        }
        return buildProjectProjection(planned.blueprint, {
          source,
          workspacePolicy,
        });
      };

      const withFailingEntry = (
        projection: ReturnType<typeof buildCurrentProjection>,
        entryPath: string,
      ) => ({
        ...projection,
        entries: [
          ...projection.entries,
          {
            path: entryPath,
            content: new TextEncoder().encode("too-long\n"),
            executable: false,
          },
        ],
      });

      const assertSucceededResult = (targetDir: string): void => {
        assert.equal(
          readFileSync(path.join(targetDir, "README.md"), "utf8"),
          "hello\n",
        );
        assert.equal(
          readFileSync(path.join(targetDir, "packages/my-bin/ok.txt"), "utf8"),
          "fixed\n",
        );
        const runShPath = path.join(targetDir, "packages/my-bin/bin/run.sh");
        assert.equal(readFileSync(runShPath, "utf8"), "#!/bin/sh\necho ok\n");
        assert.equal(statSync(runShPath).mode & 0o777, 0o755);
        assert.equal(
          statSync(path.join(targetDir, "README.md")).mode & 0o111,
          0,
        );
        assert.equal(
          existsSync(path.join(targetDir, "packages/my-bin", longFileName)),
          false,
        );
      };

      // Case A: Originally absent target directory (nested under an absent parent).
      const absentParent = path.join(hostDir, "absent-parent");
      const absentTarget = path.join(absentParent, "my-app");
      const failingAbsentProjection = withFailingEntry(
        buildCurrentProjection("absent-parent/my-app"),
        longRelPath,
      );
      const absentFail = writeProjectProjection(failingAbsentProjection);
      assert.equal(absentFail.ok, false);
      if (!absentFail.ok) {
        assert.equal(absentFail.targetDir, absentTarget);
        assert.match(absentFail.error.message, /ENAMETOOLONG/u);
        assert.equal(absentFail.error.message.includes(longRelPath), true);
      }
      assert.equal(existsSync(absentTarget), false);
      assert.equal(existsSync(absentParent), false);

      // Case B: Originally existing empty target directory.
      const emptyTarget = path.join(hostDir, "empty-app");
      mkdirSync(emptyTarget);
      const failingEmptyProjection = withFailingEntry(
        buildCurrentProjection("empty-app"),
        longRelPath,
      );
      const emptyFail = writeProjectProjection(failingEmptyProjection);
      assert.equal(emptyFail.ok, false);
      if (!emptyFail.ok) {
        assert.equal(emptyFail.targetDir, emptyTarget);
        assert.match(emptyFail.error.message, /ENAMETOOLONG/u);
        assert.equal(emptyFail.error.message.includes(longRelPath), true);
      }
      assert.equal(existsSync(emptyTarget), true);
      assert.equal(statSync(emptyTarget).isDirectory(), true);
      assert.deepStrictEqual(readdirSync(emptyTarget), []);

      // Fix the input template and retry directly against both targets.
      writeFileSync(path.join(fixture.cliDir, "ok.txt"), "fixed\n");

      const retryAbsent = writeProjectProjection(
        buildCurrentProjection("absent-parent/my-app"),
      );
      assert.deepStrictEqual(retryAbsent, { ok: true });
      assertSucceededResult(absentTarget);

      const retryEmpty = writeProjectProjection(
        buildCurrentProjection("empty-app"),
      );
      assert.deepStrictEqual(retryEmpty, { ok: true });
      assertSucceededResult(emptyTarget);

      // Case C: Directory creation failure mid-write also rolls back completely.
      const longDirTarget = path.join(hostDir, "long-dir-app");
      const longDirRelPath = `packages/my-bin/zzz-${"d".repeat(300)}/file.txt`;
      const longDirFail = writeProjectProjection(
        withFailingEntry(
          buildCurrentProjection("long-dir-app"),
          longDirRelPath,
        ),
      );
      assert.equal(longDirFail.ok, false);
      if (!longDirFail.ok) {
        assert.match(longDirFail.error.message, /ENAMETOOLONG/u);
        assert.equal(longDirFail.error.message.includes(longDirRelPath), true);
      }
      assert.equal(existsSync(longDirTarget), false);
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  void it("leaves non-empty directories, files, and symlinks untouched without deleting unowned targets", () => {
    const hostDir = mkdtempSync(path.join(tmpdir(), "template-preserve-"));
    try {
      const workspacePolicy = createPolicy();
      const fixture = createBaseFixture(hostDir);
      const source = createWorkspaceSourceContext(hostDir);

      const makeProjection = (dir: string) => {
        const planned = planProject({
          cwd: hostDir,
          dir,
          presetSpecs: ["cli:my-bin"],
          source,
          workspaceRoot: fixture.workspaceRoot,
          presets: fixture.presets,
          workspacePolicy,
        });
        assert.equal(planned.ok, true);
        if (!planned.ok) {
          throw new Error("Expected valid plan");
        }
        return buildProjectProjection(planned.blueprint, {
          source,
          workspacePolicy,
        });
      };

      // 1. Existing non-empty directory remains untouched.
      const nonEmptyDir = path.join(hostDir, "non-empty");
      mkdirSync(nonEmptyDir);
      writeFileSync(path.join(nonEmptyDir, "existing.txt"), "keep-me\n");
      const nonEmptyResult = writeProjectProjection(
        makeProjection("non-empty"),
      );
      assert.equal(nonEmptyResult.ok, false);
      assert.deepStrictEqual(readdirSync(nonEmptyDir), ["existing.txt"]);
      assert.equal(
        readFileSync(path.join(nonEmptyDir, "existing.txt"), "utf8"),
        "keep-me\n",
      );

      // 2. Existing regular file remains untouched.
      const regularFile = path.join(hostDir, "existing-file");
      writeFileSync(regularFile, "original\n");
      const fileResult = writeProjectProjection(
        makeProjection("existing-file"),
      );
      assert.equal(fileResult.ok, false);
      assert.equal(readFileSync(regularFile, "utf8"), "original\n");

      // 3. Broken symlink remains untouched with clear non-directory error.
      const brokenLink = path.join(hostDir, "broken-link");
      symlinkSync(path.join(hostDir, "does-not-exist"), brokenLink);
      const brokenResult = writeProjectProjection(
        makeProjection("broken-link"),
      );
      assert.equal(brokenResult.ok, false);
      if (!brokenResult.ok) {
        assert.match(
          brokenResult.error.message,
          /exists and is not a directory/u,
        );
      }
      assert.equal(lstatSync(brokenLink).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(brokenLink),
        path.join(hostDir, "does-not-exist"),
      );

      // 4. Symlink to a file remains untouched.
      const fileLinkTarget = path.join(hostDir, "real-file.txt");
      writeFileSync(fileLinkTarget, "keep-target\n");
      const fileLink = path.join(hostDir, "file-link");
      symlinkSync(fileLinkTarget, fileLink);
      const fileLinkResult = writeProjectProjection(
        makeProjection("file-link"),
      );
      assert.equal(fileLinkResult.ok, false);
      if (!fileLinkResult.ok) {
        assert.match(
          fileLinkResult.error.message,
          /exists and is not a directory/u,
        );
      }
      assert.equal(lstatSync(fileLink).isSymbolicLink(), true);
      assert.equal(readFileSync(fileLinkTarget, "utf8"), "keep-target\n");

      // 5. Symlink to an empty directory (even with trailing slash) is rejected without writing through it.
      const realEmptyDir = path.join(hostDir, "real-empty");
      mkdirSync(realEmptyDir);
      const dirLink = path.join(hostDir, "dir-link");
      symlinkSync(realEmptyDir, dirLink);
      const dirLinkResult = writeProjectProjection(makeProjection("dir-link/"));
      assert.equal(dirLinkResult.ok, false);
      if (!dirLinkResult.ok) {
        assert.match(
          dirLinkResult.error.message,
          /exists and is not a directory/u,
        );
      }
      assert.equal(lstatSync(dirLink).isSymbolicLink(), true);
      assert.deepStrictEqual(readdirSync(realEmptyDir), []);

      // 6. Duplicate entry path in a manually constructed projection fails with EEXIST and rolls back cleanly.
      const dupTarget = path.join(hostDir, "dup-entry");
      const baseProj = makeProjection("dup-entry");
      const dupResult = writeProjectProjection({
        ...baseProj,
        entries: [
          {
            path: "a.txt",
            content: new TextEncoder().encode("first\n"),
            executable: false,
          },
          {
            path: "a.txt",
            content: new TextEncoder().encode("second\n"),
            executable: false,
          },
        ],
      });
      assert.equal(dupResult.ok, false);
      if (!dupResult.ok) {
        assert.match(dupResult.error.message, /EEXIST/u);
        assert.equal(dupResult.error.message.includes("a.txt"), true);
      }
      assert.equal(existsSync(dupTarget), false);
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
    }
  });
});
