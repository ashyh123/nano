import type { PtcToolBindings, PtcToolHandler } from "./ptc-sandbox.js";

export interface PtcMethodSpec {
  name: string;
  signature: string;
  description?: string;
  handler: PtcToolHandler;
}

export interface PtcNamespaceSpec {
  namespace: string;
  description: string;
  methods: PtcMethodSpec[];
}

export interface PtcNamespaceSummary {
  namespace: string;
  description: string;
  methodNames: string[];
}

/**
 * Registry of grouped read-only PTC tool namespaces for progressive discovery
 * (`tools.discover(query?)` -> `.d.ts`) and lazy binding (`tools.use(namespace)`).
 */
export class PtcNamespaceRegistry {
  private readonly namespaces = new Map<string, PtcNamespaceSpec>();

  registerNamespace(spec: PtcNamespaceSpec): void {
    const namespace = spec.namespace.trim();
    if (!namespace) {
      throw new Error("PTC namespace name must be non-empty");
    }
    const methods: PtcMethodSpec[] = spec.methods.map((method) => {
      const name = method.name.trim();
      if (!name) {
        throw new Error(`PTC method name in namespace "${namespace}" must be non-empty`);
      }
      return {
        ...method,
        name,
        signature: method.signature.trim(),
      };
    });
    this.namespaces.set(namespace, {
      namespace,
      description: spec.description.trim(),
      methods,
    });
  }

  hasNamespace(namespace: string): boolean {
    return this.namespaces.has(namespace);
  }

  listNamespaces(): PtcNamespaceSummary[] {
    return Array.from(this.namespaces.values()).map((spec) => ({
      namespace: spec.namespace,
      description: spec.description,
      methodNames: spec.methods.map((m) => m.name),
    }));
  }

  getNamespaceSpec(namespace: string): PtcNamespaceSpec | undefined {
    return this.namespaces.get(namespace);
  }

  /**
   * Returns compact `.d.ts` declarations for all registered namespaces,
   * optionally filtered by a case-insensitive substring query.
   */
  discover(query?: string): string {
    const needle = query?.trim().toLowerCase() ?? "";
    const blocks: string[] = [];

    for (const spec of this.namespaces.values()) {
      const nsMatches =
        needle.length === 0 ||
        spec.namespace.toLowerCase().includes(needle) ||
        spec.description.toLowerCase().includes(needle);

      const matchingMethods = nsMatches
        ? spec.methods
        : spec.methods.filter(
            (m) =>
              m.name.toLowerCase().includes(needle) ||
              m.signature.toLowerCase().includes(needle) ||
              (m.description?.toLowerCase().includes(needle) ?? false),
          );

      if (matchingMethods.length === 0) {
        continue;
      }

      const lines: string[] = [];
      if (spec.description) {
        lines.push(`/** ${spec.description} */`);
      }
      lines.push(`declare namespace ${spec.namespace} {`);
      for (const method of matchingMethods) {
        if (method.description) {
          lines.push(`  /** ${method.description} */`);
        }
        const rawSig = method.signature.endsWith(";") ? method.signature : `${method.signature};`;
        const decl =
          rawSig.startsWith("function ") || rawSig.startsWith(`${method.name}(`)
            ? rawSig.startsWith("function ")
              ? rawSig
              : `function ${rawSig}`
            : `function ${method.name}${rawSig}`;
        lines.push(`  ${decl}`);
      }
      lines.push("}");
      blocks.push(lines.join("\n"));
    }

    if (blocks.length === 0) {
      return `// No PTC namespaces matched "${query?.trim() ?? ""}"`;
    }
    return blocks.join("\n\n");
  }

  /**
   * Returns a bound method map for the requested namespace or throws a clean
   * error listing available namespaces.
   */
  use(namespace: string): PtcToolBindings {
    const spec = this.namespaces.get(namespace);
    if (!spec) {
      const available = Array.from(this.namespaces.keys()).join(", ");
      throw new Error(
        available.length > 0
          ? `Unknown PTC namespace "${namespace}". Available: ${available}`
          : `Unknown PTC namespace "${namespace}". No namespaces registered.`,
      );
    }
    const bindings: PtcToolBindings = {};
    for (const method of spec.methods) {
      bindings[method.name] = method.handler;
    }
    return Object.freeze(bindings);
  }
}
