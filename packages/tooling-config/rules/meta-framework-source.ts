import { type DiagnosticLocation } from "@boringparts/verule";

export const productionSource = "packages/template/src/";
const nodeTypes = /(?:^|\/)@types\/node\/(.+)\.d\.ts$/u;

export function nodeApi(
  at: DiagnosticLocation | null | undefined,
): string | undefined {
  return nodeTypes.exec(at?.file ?? "")?.[1];
}
