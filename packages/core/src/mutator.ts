import { assertSync, OneWriteError } from "./errors.ts";
import type { DeriveEmitTarget, FactJournal, FactRecord } from "./types.ts";

export function trackMutator<TArgs extends readonly unknown[], TResult>(
  journal: FactJournal,
  spec: {
    readonly run: (...args: TArgs) => TResult;
    readonly record: (
      args: TArgs,
      result: TResult
    ) => FactRecord | readonly FactRecord[] | null | undefined;
  }
): (...args: TArgs) => TResult {
  return (...args: TArgs): TResult => {
    const result = assertSync(spec.run(...args), "mutator.run");
    const facts = assertSync(spec.record(args, result), "mutator.record");
    journal.record(facts);
    return result;
  };
}

export function createRestrictedDeriveJournal(
  inner: FactJournal,
  ruleId: string,
  emits: readonly DeriveEmitTarget[]
): FactJournal {
  const allowedByResource: Map<string, ReadonlySet<string> | "ALL"> = new Map();
  for (const target of emits) {
    const prev = allowedByResource.get(target.resource.name);
    if (!target.aspects || target.aspects.length === 0 || prev === "ALL") {
      allowedByResource.set(target.resource.name, "ALL");
    } else {
      allowedByResource.set(target.resource.name, new Set([...(prev ?? []), ...target.aspects]));
    }
  }

  function throwUndeclared(target: string): never {
    throw new OneWriteError(
      "UNDECLARED_DERIVE_EMIT",
      `Derive rule "${ruleId}" emitted undeclared "${target}".`
    );
  }

  const validateOne = (item: FactRecord): void => {
    const resName = item.resource.name;
    const rule = allowedByResource.get(resName);
    if (rule === undefined) throwUndeclared(resName);
    if (rule !== "ALL") {
      if (!item.aspects || item.aspects.length === 0) throwUndeclared(`${resName}:*`);
      for (const aspect of item.aspects) {
        if (!rule.has(aspect)) throwUndeclared(`${resName}:${aspect}`);
      }
    }
  };

  return {
    record(fact: FactRecord | readonly FactRecord[] | null | undefined): void {
      if (fact == null) return;
      if (Array.isArray(fact)) {
        for (const item of fact) validateOne(item);
      } else {
        validateOne(fact as FactRecord);
      }
      inner.record(fact);
    },
  };
}
