import { defineRule } from "@boringparts/verule";

const sourcesLayer = "packages/template/src/sources/";
const coreLayer = "packages/template/src/core/";

export const sourcesToCoreLayering = defineRule({
  id: "sources-to-core-layering",
  description:
    "Keep the source-loading layer independent of the core composition layer.",
  async run(ctx) {
    const files = ctx.project.sourceFiles.filter((file) =>
      file.startsWith(sourcesLayer),
    );
    if (files.length === 0) {
      return;
    }

    const dependencies = await ctx.moduleDependencies({ files });
    for (const dependency of dependencies) {
      if (dependency.status === "inconclusive") {
        ctx.recordGaps(dependency.gaps, {
          relatedLocation: dependency.location,
        });
        continue;
      }
      if (dependency.status !== "resolved") {
        continue;
      }

      let coreFile = dependency.targetFile.startsWith(coreLayer)
        ? dependency.targetFile
        : undefined;
      if (coreFile === undefined && dependency.bindings.length > 0) {
        const bindings = await ctx.resolveDeclarations(
          dependency.bindings.map((binding) => binding.syntax),
          { select: { location: true } },
        );
        coreFile = bindings.find((binding) =>
          binding.location?.file.startsWith(coreLayer),
        )?.location?.file;
      }

      if (
        coreFile === undefined &&
        (dependency.bindings.length === 0 ||
          dependency.bindings.some((binding) => binding.importedName === "*"))
      ) {
        // A namespace, star export, or unbound import can expose the barrel's entire export surface.
        const seen = new Set([dependency.file]);
        const queue = [dependency.targetFile];
        for (const file of queue) {
          if (seen.has(file) || !file.startsWith("packages/template/src/")) {
            continue;
          }
          seen.add(file);
          const exports = await ctx.moduleDependencies({
            files: [file],
            kinds: ["export"],
          });
          for (const reexport of exports) {
            if (reexport.status === "resolved") {
              if (reexport.targetFile.startsWith(coreLayer)) {
                coreFile = reexport.targetFile;
                break;
              }
              queue.push(reexport.targetFile);
            }
          }
          if (coreFile !== undefined) {
            break;
          }
        }
      }

      if (coreFile !== undefined) {
        ctx.report({
          at: dependency.specifierLocation ?? dependency.location,
          message: `Source loading depends on core composition through ${coreFile}.`,
          basis: dependency.evidence,
        });
      }
    }
  },
});
