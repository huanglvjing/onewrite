export interface OneWriteBoundaryRuleOptions {
  /** 允许直接访问底层数据库连接的文件路径后缀或子串白名单 */
  readonly allowedFilePatterns?: readonly string[];
  /** 禁止在业务层直接导入的底层数据库驱动模块名或路径片段 */
  readonly restrictedImports?: readonly string[];
  /** 禁止在受控仓储外直接调用裸写方法的数据库实例标识符或末端成员名（如 db / this.db / ctx.sqlite） */
  readonly restrictedObjects?: readonly string[];
  /** 禁止在受控仓储外直接调用的裸数据库写方法名 */
  readonly restrictedWriteMethods?: readonly string[];
}

export interface EslintRuleContextLike {
  readonly filename?: string;
  getFilename?: () => string;
  report(descriptor: {
    readonly node: unknown;
    readonly messageId: "restrictedDbImport" | "restrictedRawWriteCall";
    readonly data?: Readonly<Record<string, string>>;
  }): void;
}

export interface EslintRuleModuleLike {
  readonly meta: {
    readonly type: "problem";
    readonly docs: {
      readonly description: string;
    };
    readonly messages: {
      readonly restrictedDbImport: string;
      readonly restrictedRawWriteCall: string;
    };
    readonly schema: readonly unknown[];
  };
  create(context: EslintRuleContextLike): Readonly<Record<string, (node: any) => void>>;
}

interface AstExprLike {
  readonly type?: string;
  readonly name?: string;
  readonly object?: AstExprLike;
  readonly property?: AstExprLike;
}

const DEFAULT_ALLOWED_PATTERNS: readonly string[] = [
  "mutators.ts",
  "/mutators/",
  "/migrations/",
  "/db/",
  ".test.ts",
  ".test.tsx",
  ".spec.ts",
];

const DEFAULT_RESTRICTED_IMPORTS: readonly string[] = [
  "node:sqlite",
  "better-sqlite3",
  "bun:sqlite",
];

const DEFAULT_RESTRICTED_OBJECTS: readonly string[] = ["db", "rawDb", "sqlite"];

const DEFAULT_RESTRICTED_METHODS: readonly string[] = ["exec", "prepare"];

function normalizeSlashes(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function isFileAllowed(filePath: string, patterns: readonly string[]): boolean {
  const norm = normalizeSlashes(filePath);
  for (const p of patterns) {
    if (norm.endsWith(p) || norm.includes(p)) {
      return true;
    }
  }
  return false;
}

function matchesImport(source: string, restricted: readonly string[]): boolean {
  for (const pattern of restricted) {
    if (source === pattern || source.endsWith(`/${pattern}`)) {
      return true;
    }
  }
  return false;
}

function formatExprChain(node: AstExprLike | undefined): string {
  if (!node) {
    return "";
  }
  if (node.type === "ThisExpression") {
    return "this";
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "MemberExpression" && node.property?.type === "Identifier") {
    const prefix = formatExprChain(node.object);
    const prop = node.property.name ?? "";
    return prefix.length > 0 ? `${prefix}.${prop}` : prop;
  }
  return "";
}

function matchRestrictedReceiver(
  receiver: AstExprLike | undefined,
  restrictedObjects: ReadonlySet<string>
): string | null {
  if (!receiver) {
    return null;
  }
  if (receiver.type === "Identifier" && typeof receiver.name === "string") {
    return restrictedObjects.has(receiver.name) ? receiver.name : null;
  }
  if (
    receiver.type === "MemberExpression" &&
    receiver.property?.type === "Identifier" &&
    typeof receiver.property.name === "string" &&
    restrictedObjects.has(receiver.property.name)
  ) {
    const chain = formatExprChain(receiver);
    return chain.length > 0 ? chain : receiver.property.name;
  }
  return null;
}

export function createOneWriteBoundaryRule(
  defaults?: OneWriteBoundaryRuleOptions
): EslintRuleModuleLike {
  const allowedPatterns = defaults?.allowedFilePatterns ?? DEFAULT_ALLOWED_PATTERNS;
  const restrictedImports = defaults?.restrictedImports ?? DEFAULT_RESTRICTED_IMPORTS;
  const restrictedObjects = new Set<string>(
    defaults?.restrictedObjects ?? DEFAULT_RESTRICTED_OBJECTS
  );
  const restrictedMethods = new Set<string>(
    defaults?.restrictedWriteMethods ?? DEFAULT_RESTRICTED_METHODS
  );

  return {
    meta: {
      type: "problem",
      docs: {
        description:
          "Prevent bypassing OneWrite controlled execution shell by importing or invoking raw database drivers outside mutators.",
      },
      messages: {
        restrictedDbImport:
          'Direct database driver import "{{source}}" is forbidden outside mutator/migration modules. Wrap writes with trackMutator() and invoke via ow.actions["..."]() so AtomicRules and EffectRules are never bypassed.',
        restrictedRawWriteCall:
          'Direct raw SQL call "{{obj}}.{{method}}()" is forbidden outside mutator modules. Encapsulate mutations inside trackMutator(journal, { run, record }) and execute through ow.actions.',
      },
      schema: [],
    },

    create(context: EslintRuleContextLike): Readonly<Record<string, (node: any) => void>> {
      const rawFilename =
        context.filename ?? (typeof context.getFilename === "function" ? context.getFilename() : "");
      if (rawFilename.length > 0 && isFileAllowed(rawFilename, allowedPatterns)) {
        return {};
      }

      return {
        ImportDeclaration(node: { readonly source?: { readonly value?: unknown } }): void {
          const val = node.source?.value;
          if (typeof val === "string" && matchesImport(val, restrictedImports)) {
            context.report({
              node,
              messageId: "restrictedDbImport",
              data: { source: val },
            });
          }
        },

        CallExpression(node: { readonly callee?: AstExprLike }): void {
          const callee = node.callee;
          if (callee?.type === "MemberExpression" && callee.property?.type === "Identifier") {
            const methodName = callee.property.name ?? "";
            if (!restrictedMethods.has(methodName)) {
              return;
            }
            const matchedReceiver = matchRestrictedReceiver(callee.object, restrictedObjects);
            if (matchedReceiver !== null) {
              context.report({
                node,
                messageId: "restrictedRawWriteCall",
                data: { obj: matchedReceiver, method: methodName },
              });
            }
          }
        },
      };
    },
  };
}
