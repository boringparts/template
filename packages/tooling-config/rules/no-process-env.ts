import { defineRule } from "@boringparts/verule";

import { nodeApi, productionSource } from "./meta-framework-source.ts";

export const noProcessEnv = defineRule({
  id: "meta-framework-no-process-env",
  description:
    "Require the meta-framework to receive environment values explicitly.",
  async run(ctx) {
    const files = ctx.project.sourceFiles.filter((file) =>
      file.startsWith(productionSource),
    );
    if (files.length === 0) {
      return;
    }

    const processImports = await ctx.moduleDependencies({
      files,
      kinds: ["import", "export"],
    });
    const environmentNames = new Set(["env"]);
    for (const dependency of processImports) {
      if (
        dependency.specifier === "node:process" ||
        dependency.specifier === "process"
      ) {
        for (const binding of dependency.bindings) {
          if (binding.importedName === "env" && binding.localName !== null) {
            environmentNames.add(binding.localName);
          }
        }
      }
    }

    const envNodes = await ctx.findSyntax({
      files,
      kinds: ["PropertyAccessExpression", "Identifier", "StringLiteral"],
      textIncludes: [...environmentNames],
    });
    const envUses = envNodes.filter(
      (node) =>
        (node.kind === "PropertyAccessExpression" &&
          /\.\s*env$/u.test(node.text)) ||
        environmentNames.has(node.text) ||
        /^["']env["']$/u.test(node.text),
    );
    const envDeclarations = await ctx.resolveDeclarations(
      envUses.map((node) => node.ref),
      {
        select: { location: true, name: true },
      },
    );
    const environmentAccesses = envUses.filter(({ location: use }, index) => {
      const declaration = envDeclarations[index];
      return (
        declaration?.name === "env" &&
        nodeApi(declaration.location) === "process" &&
        !processImports.some(
          ({ location }) =>
            location.file === use.file &&
            location.start <= use.start &&
            location.end >= use.end,
        )
      );
    });
    for (const { location } of environmentAccesses) {
      if (
        environmentAccesses.some(
          (other) =>
            other.location.file === location.file &&
            other.location.start < location.start &&
            other.location.end >= location.end,
        )
      ) {
        continue;
      }
      ctx.report({
        at: location,
        message:
          "Receive environment values explicitly instead of reading process.env.",
      });
    }

    const destructures = await ctx.findSyntax({
      files,
      kinds: ["VariableDeclaration"],
      textIncludes: ["env"],
    });
    for (const node of destructures) {
      if (
        !node.initializer ||
        !/^\s*\{[^}]*?[,{]\s*env\s*(?=[:,}=])/u.test(`{${node.text}`)
      )
        continue;
      const [receiver] = await ctx.resolveDeclarations([node.initializer], {
        select: { name: true, location: true },
      });
      if (
        receiver?.name !== "process" ||
        !/(?:^|\/)@types\/node\/(?:process|globals)\.d\.ts$/u.test(
          receiver.location?.file ?? "",
        )
      )
        continue;
      if (
        environmentAccesses.some(
          ({ location }) =>
            location.file === node.location.file &&
            node.location.start <= location.start &&
            location.end <= node.location.end,
        )
      )
        continue;
      ctx.report({
        at: node.location,
        message:
          "Receive environment values explicitly instead of reading process.env.",
      });
    }
  },
});
