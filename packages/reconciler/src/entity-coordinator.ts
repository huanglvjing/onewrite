import type { FieldStateMachine } from "./field-machine.ts";

export class EntityCoordinator {
  readonly entityKey: string;
  readonly #fields: Map<string, FieldStateMachine<any>> = new Map();
  readonly #queue: string[] = [];
  readonly #waiters: Map<string, Array<() => void>> = new Map();
  #activeFieldName: string | null = null;
  readonly #onIdleCheck: (machine: FieldStateMachine<any>) => void;

  constructor(entityKey: string, onIdleCheck: (machine: FieldStateMachine<any>) => void) {
    this.entityKey = entityKey;
    this.#onIdleCheck = onIdleCheck;
  }

  registerField(machine: FieldStateMachine<any>): void {
    this.#fields.set(machine.fieldName, machine);
  }

  unregisterField(fieldName: string): void {
    this.#fields.delete(fieldName);
    const idx = this.#queue.indexOf(fieldName);
    if (idx !== -1) {
      this.#queue.splice(idx, 1);
    }
    this.#resolveWaiters(fieldName);
  }

  isEmpty(): boolean {
    return this.#fields.size === 0 && this.#activeFieldName === null && this.#queue.length === 0;
  }

  enqueueSave(fieldName: string, prioritize: boolean = false): Promise<void> {
    const machine = this.#fields.get(fieldName);
    if (!machine || (this.#activeFieldName !== fieldName && !machine.canFlushNow())) {
      return Promise.resolve();
    }

    const promise = new Promise<void>((resolve) => {
      const list = this.#waiters.get(fieldName) ?? [];
      list.push(resolve);
      this.#waiters.set(fieldName, list);
    });

    if (this.#activeFieldName !== fieldName && !this.#queue.includes(fieldName)) {
      if (prioritize) {
        this.#queue.unshift(fieldName);
      } else {
        this.#queue.push(fieldName);
      }
    }

    this.#pump();
    return promise;
  }

  disposeAll(): void {
    this.#queue.length = 0;
    this.#activeFieldName = null;
    for (const fieldName of this.#waiters.keys()) {
      this.#resolveWaiters(fieldName);
    }
    this.#fields.clear();
  }

  #pump(): void {
    if (this.#activeFieldName !== null) {
      return;
    }

    while (this.#queue.length > 0) {
      const nextFieldName = this.#queue.shift();
      if (nextFieldName === undefined) {
        return;
      }
      const machine = this.#fields.get(nextFieldName);
      if (!machine) {
        this.#resolveWaiters(nextFieldName);
        continue;
      }
      const inflight = machine.beginInflightSave();
      if (inflight === null) {
        this.#resolveWaiters(nextFieldName);
        this.#onIdleCheck(machine);
        continue;
      }

      this.#activeFieldName = nextFieldName;
      const onSave = machine.getOnSave();

      void Promise.resolve()
        .then(() =>
          onSave({
            value: inflight.sentValue,
            expectedVersion: inflight.expectedVersion,
            clientMutationId: inflight.clientMutationId,
          })
        )
        .then(
          (result) => {
            if (!this.#fields.has(nextFieldName)) {
              this.#finishUnregistered(nextFieldName);
              return;
            }
            const settlement = machine.settleSaveSuccess(result);
            for (const [otherName, sibling] of this.#fields) {
              if (otherName !== nextFieldName) {
                sibling.onSiblingSavedVersion(result.newVersion);
              }
            }
            this.#activeFieldName = null;
            if (settlement.needsFollowUpSave) {
              if (!this.#queue.includes(nextFieldName)) {
                this.#queue.push(nextFieldName);
              }
            } else {
              this.#resolveWaiters(nextFieldName);
              this.#onIdleCheck(machine);
            }
            this.#pump();
          },
          (err: unknown) => {
            if (!this.#fields.has(nextFieldName)) {
              this.#finishUnregistered(nextFieldName);
              return;
            }
            const action = machine.settleSaveFailure(err);
            this.#activeFieldName = null;
            if (action === "immediate-rebase") {
              if (!this.#queue.includes(nextFieldName)) {
                this.#queue.unshift(nextFieldName);
              }
            } else {
              this.#resolveWaiters(nextFieldName);
              this.#onIdleCheck(machine);
            }
            this.#pump();
          }
        );
      return;
    }
  }

  #finishUnregistered(fieldName: string): void {
    if (this.#activeFieldName === fieldName) {
      this.#activeFieldName = null;
    }
    this.#resolveWaiters(fieldName);
    this.#pump();
  }

  #resolveWaiters(fieldName: string): void {
    const list = this.#waiters.get(fieldName);
    if (!list) {
      return;
    }
    this.#waiters.delete(fieldName);
    for (const resolve of list) {
      resolve();
    }
  }
}
