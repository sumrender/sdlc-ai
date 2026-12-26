import { extractSecretRefs, type ProjectConfigV3 } from "@sdlc-ai/shared";
import { extractProviderSecretNames, FORBIDDEN_WORKER_SECRET_NAMES } from "../execution/sandbox/config.js";

function resolveDependencyClosure(config: ProjectConfigV3, componentIds: readonly string[]): string[] {
  const byId = new Map(config.components.map((c) => [c.id, c]));
  const needed = new Set<string>();
  const queue = [...componentIds];
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || needed.has(id)) continue;
    const comp = byId.get(id);
    if (!comp) continue;
    needed.add(id);
    if (comp.verify?.setupComponents) {
      for (const s of comp.verify.setupComponents) queue.push(s);
    }
    if (comp.verify?.includeDependencySetup !== false) {
      for (const d of comp.dependsOn) queue.push(d);
    }
  }
  return [...needed];
}

export function buildE2eResolvedSecrets(
  config: ProjectConfigV3,
  targetComponentIds: readonly string[],
  decryptedSecrets: Record<string, string>,
): Record<string, string> {
  const refs = new Set<string>();
  for (const name of extractSecretRefs(config.runtime.env)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.globalSetup)) refs.add(name);
  for (const name of extractSecretRefs(config.runtime.sidecars)) refs.add(name);

  const neededIds = new Set(resolveDependencyClosure(config, targetComponentIds));
  const targetSet = new Set(targetComponentIds);

  for (const comp of config.components) {
    if (!neededIds.has(comp.id)) continue;
    for (const name of extractSecretRefs(comp.setup)) refs.add(name);
    for (const name of extractSecretRefs(comp.envFiles)) refs.add(name);
    if (targetSet.has(comp.id) && comp.verify) {
      for (const name of extractSecretRefs(comp.verify)) refs.add(name);
    }
  }

  const forbidden = new Set(FORBIDDEN_WORKER_SECRET_NAMES);
  for (const name of extractProviderSecretNames(config)) {
    forbidden.add(name);
  }

  const resolved: Record<string, string> = {};
  for (const name of refs) {
    if (forbidden.has(name)) continue;
    const val = decryptedSecrets[name];
    if (val !== undefined && val.length > 0) {
      resolved[name] = val;
    }
  }
  return resolved;
}
