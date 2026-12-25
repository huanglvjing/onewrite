export interface OneWriteBoundaryRuleOptions {
  /** 允许直接访问底层数据库连接的文件路径后缀或子串白名单 */
  readonly allowedFilePatterns?: readonly string[];
  /** 禁止在业务层直接导入的底层数据库驱动模块名或路径片段 */
  readonly restrictedImports?: readonly string[];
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

export function createOneWriteBoundaryRule(
  defaults?: OneWriteBoundaryRuleOptions
): EslintRuleModuleLike {
  const allowedPatterns = defaults?.allowedFilePatterns ?? DEFAULT_ALLOWED_PATTERNS;
  const restrictedImports = defaults?.restrictedImports ?? DEFAULT_RESTRICTED_IMPORTS;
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

        CallExpression(node: {
          readonly callee?: {
            readonly type?: string;
            readonly object?: { readonly type?: string; readonly name?: string };
            readonly property?: { readonly type?: string; readonly name?: string };
          };
        }): void {
          const callee = node.callee;
          if (
            callee?.type === "MemberExpression" &&
            callee.object?.type === "Identifier" &&
            callee.property?.type === "Identifier"
          ) {
            const objName = callee.object.name ?? "";
            const methodName = callee.property.name ?? "";
            if (
              (objName === "db" || objName === "rawDb" || objName === "sqlite") &&
              restrictedMethods.has(methodName)
            ) {
              context.report({
                node,
                messageId: "restrictedRawWriteCall",
                data: { obj: objName, method: methodName },
              });
            }
          }
        },
      };
    },
  };
}
