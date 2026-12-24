import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { normalizeRelativePackagePath } from "../sources/index.ts";
import type { MaterializeResult, ProjectProjection } from "./types.ts";

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function createNotDirectoryError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(
    `ENOTDIR: path exists and is not a directory, mkdir '${targetPath}'`,
  ) as NodeJS.ErrnoException;
  error.code = "ENOTDIR";
  return error;
}

function createMissingTargetDirs(
  resolvedTargetDir: string,
  createdDirs: string[],
): void {
  const pending: string[] = [resolvedTargetDir];
  let current = path.dirname(resolvedTargetDir);

  // Use statSync for ancestors above the target so symlinked system parents still resolve.
  while (current !== pending.at(-1)) {
    try {
      const stats = statSync(current);
      if (!stats.isDirectory()) {
        throw createNotDirectoryError(current);
      }
      break;
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
    pending.push(current);
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const dir = pending[index]!;
    mkdirSync(dir);
    createdDirs.push(dir);
  }
}

function ensureSubdirectories(
  resolvedTargetDir: string,
  dirSegments: readonly string[],
  createdDirs: string[],
): void {
  let current = resolvedTargetDir;
  for (const segment of dirSegments) {
    current = path.join(current, segment);
    try {
      const stats = lstatSync(current);
      if (!stats.isDirectory()) {
        throw createNotDirectoryError(current);
      }
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
      mkdirSync(current);
      createdDirs.push(current);
    }
  }
}

function rollbackCreatedPaths(
  createdFiles: readonly string[],
  createdDirs: readonly string[],
): string[] {
  const rollbackErrors: string[] = [];

  for (let index = createdFiles.length - 1; index >= 0; index -= 1) {
    const filePath = createdFiles[index]!;
    try {
      unlinkSync(filePath);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        rollbackErrors.push(
          `${filePath} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
  }

  // Use rmdirSync so rollback never deletes directories containing unowned files.
  for (let index = createdDirs.length - 1; index >= 0; index -= 1) {
    const dirPath = createdDirs[index]!;
    try {
      rmdirSync(dirPath);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        rollbackErrors.push(
          `${dirPath} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
  }

  return rollbackErrors;
}

/**
 * Writes a `ProjectProjection` to disk if the target directory is absent or empty.
 * Leaves existing non-empty directories and non-directory targets (including symlinks)
 * untouched. On ordinary write I/O failures, rolls back only files and empty directories
 * created by this call so the caller can retry on the same target path; does not provide
 * crash or power-loss recovery.
 */
export function writeProjectProjection(
  projection: ProjectProjection,
): MaterializeResult {
  const { targetDir } = projection.blueprint;
  const resolvedTargetDir = path.resolve(targetDir);
  const createdDirs: string[] = [];
  const createdFiles: string[] = [];
  let currentEntryPath: string | undefined;

  try {
    let targetExists = true;
    try {
      const stats = lstatSync(resolvedTargetDir);
      if (!stats.isDirectory()) {
        return {
          ok: false,
          targetDir,
          error: {
            message: `Target path exists and is not a directory: ${targetDir}`,
            suggestion:
              "Choose a new directory path or an empty directory for initialization.",
          },
        };
      }
      if (readdirSync(resolvedTargetDir).length > 0) {
        return {
          ok: false,
          targetDir,
          error: {
            message: `Target directory is not empty: ${targetDir}`,
            suggestion:
              "Initialize into a new or empty directory, or remove existing files first.",
          },
        };
      }
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
      targetExists = false;
    }

    if (!targetExists) {
      createMissingTargetDirs(resolvedTargetDir, createdDirs);
    }

    for (const entry of projection.entries) {
      currentEntryPath = entry.path;
      const normalizedPath = normalizeRelativePackagePath(entry.path);
      if (normalizedPath === undefined) {
        throw new Error(`Invalid projection entry path "${entry.path}".`);
      }

      const segments = normalizedPath.split("/");
      ensureSubdirectories(
        resolvedTargetDir,
        segments.slice(0, -1),
        createdDirs,
      );

      const outputPath = path.join(resolvedTargetDir, normalizedPath);
      // Exclusive creation ensures rollback only claims ownership of files created by this call.
      const fd = openSync(outputPath, "wx");
      createdFiles.push(outputPath);
      try {
        writeFileSync(fd, entry.content);
        if (entry.executable && process.platform !== "win32") {
          fchmodSync(fd, 0o755);
        }
      } finally {
        closeSync(fd);
      }
    }
    return { ok: true };
  } catch (error) {
    const rollbackErrors = rollbackCreatedPaths(createdFiles, createdDirs);
    const location =
      currentEntryPath === undefined ? "" : ` at "${currentEntryPath}"`;
    const reason = error instanceof Error ? error.message : String(error);
    const rollbackSuffix =
      rollbackErrors.length === 0
        ? ""
        : `; rollback could not remove: ${rollbackErrors.join("; ")}`;
    return {
      ok: false,
      targetDir,
      error: {
        message: `Failed to write initialized repository${location}: ${reason}${rollbackSuffix}`,
        suggestion:
          "Check filesystem permissions and target directory path, then try again.",
      },
    };
  }
}
