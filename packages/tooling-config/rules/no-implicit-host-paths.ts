import { defineRule } from "@boringparts/verule";

import { nodeApi, productionSource } from "./meta-framework-source.ts";

const hostPaths = /\bimport\s*\.\s*meta\s*\.\s*(?:url|dirname|filename)\b/u;

export const noImplicitHostPaths = defineRule({
  id: "meta-framework-no-implicit-host-paths",
  description: "Require the meta-framework to receive host paths explicitly.",
  async run(ctx) {
    const files = ctx.project.sourceFiles.filter((file) =>
      file.startsWith(productionSource),
    );
    if (files.length === 0) {
      return;
    }

    const calls = await ctx.findSyntax({
      files,
      kinds: ["CallExpression", "NewExpression"],
    });
    const declarations = await ctx.resolveDeclarations(
      calls.map((node) => node.ref),
      {
        select: { location: true, name: true },
      },
    );
    const cwdMembers = await ctx.findSyntax({
      files,
      kinds: ["PropertyAccessExpression"],
      textIncludes: ["cwd"],
    });
    const cwdDeclarations = await ctx.resolveDeclarations(
      cwdMembers.map(({ ref }) => ref),
      {
        select: { location: true, name: true },
      },
    );
    const cwdValues = cwdMembers.filter((_, i) => {
      const declaration = cwdDeclarations[i];
      return (
        declaration?.name === "cwd" &&
        nodeApi(declaration.location) === "process"
      );
    });
    const calleeExpressions = new Map(
      calls.flatMap((call, i) =>
        call.kind === "CallExpression" &&
        call.expression &&
        !(
          declarations[i]?.name === "cwd" &&
          nodeApi(declarations[i]?.location) === "process"
        )
          ? [
              [
                call.expression.handleId,
                { call, callee: call.expression },
              ] as const,
            ]
          : [],
      ),
    );
    if (cwdValues.length > 0 && calleeExpressions.size > 0) {
      const indirect = await ctx.valuePropagation({
        from: cwdValues.map(({ ref }) => ref),
        to: [...calleeExpressions.values()].map(({ callee }) => callee),
        lookupFiles: files,
      });
      const reported = new Set<string>();
      for (const flow of indirect.results) {
        const hit = calleeExpressions.get(flow.to.handleId);
        if (flow.status !== "proved" || !hit || reported.has(flow.to.handleId))
          continue;
        reported.add(flow.to.handleId);
        ctx.report({
          at: hit.call.location,
          message:
            "Receive the working directory explicitly instead of calling process.cwd().",
          basis: [flow],
        });
      }
    }

    for (const [index, call] of calls.entries()) {
      const declaration = declarations[index];
      if (
        declaration?.name === "cwd" &&
        nodeApi(declaration.location) === "process"
      ) {
        ctx.report({
          at: call.location,
          message:
            "Receive the working directory explicitly instead of calling process.cwd().",
        });
      }
      if (/^import\s*\.\s*meta\s*\.\s*resolve\s*\(/u.test(call.text)) {
        ctx.report({
          at: call.location,
          message:
            "Receive the host path explicitly instead of resolving it from import.meta.",
        });
      }
    }

    const metadata = (
      await ctx.findSyntax({
        files,
        kinds: ["PropertyAccessExpression"],
        textIncludes: ["import"],
      })
    ).filter((node) => hostPaths.test(node.text));
    if (metadata.length === 0) {
      return;
    }

    const pathCalls = calls.filter((_, index) => {
      const declaration = declarations[index];
      const api = nodeApi(declaration?.location);
      return (
        api === "path" ||
        api?.startsWith("path/") === true ||
        api === "fs" ||
        api?.startsWith("fs/") === true ||
        (api === "url" &&
          (declaration?.name === "URL" ||
            declaration?.name === "fileURLToPath"))
      );
    });
    const argumentsByHandle = new Map(
      pathCalls.flatMap((call) =>
        (call.arguments ?? []).map(
          (argument) => [argument.handleId, call] as const,
        ),
      ),
    );
    if (argumentsByHandle.size === 0) {
      return;
    }
    const propagation = await ctx.valuePropagation({
      from: metadata.map((node) => node.ref),
      to: pathCalls.flatMap((call) => call.arguments ?? []),
      lookupFiles: files,
    });
    const reported = new Set<string>();
    for (const result of propagation.results) {
      const call = argumentsByHandle.get(result.to.handleId);
      if (
        result.status !== "proved" ||
        call === undefined ||
        reported.has(call.ref.handleId)
      ) {
        continue;
      }
      reported.add(call.ref.handleId);
      ctx.report({
        at: call.location,
        message:
          "Receive the host path explicitly instead of deriving it from import.meta.",
        basis: result.evidence,
      });
    }
  },
});
