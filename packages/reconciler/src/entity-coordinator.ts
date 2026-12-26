import type { FieldStateMachine } from "./field-machine.ts";
import type { InflightSave, ReconcilerCodedError, SaveEntityPatchFn } from "./types.ts";

interface BatchInflightItem {
  readonly fieldName: string;
  readonly machine: FieldStateMachine<any>;
  readonly inflight: InflightSave<any>;
}

function projectFieldError(err: unknown, fieldName: string): unknown {
  if (typeof err !== "object" || err === null) {
    return err;
  }
  const remoteValues = (err as ReconcilerCodedError).remoteValues;
  if (
    typeof remoteValues === "object" &&
    remoteValues !== null &&
    Object.prototype.hasOwnProperty.call(remoteValues, fieldName)
  ) {
    return {
      ...(err as Record<string, unknown>),
      remoteValue: remoteValues[fieldName],
    };
  }
  return err;
}

export class EntityCoordinator {
  readonly entityKey: string;
  readonly #fields: Map<string, FieldStateMachine<any>> = new Map();
  readonly #queue: string[] = [];
  readonly #waiters: Map<string, Array<() => void>> = new Map();
  readonly #activeFields: Set<string> = new Set();
  #batchMicrotaskScheduled = false;
  readonly #storeBatchSave: SaveEntityPatchFn | undefined;
  readonly #onIdleCheck: (machine: FieldStateMachine<any>) => void;

  constructor(
    entityKey: string,
    onIdleCheck: (machine: FieldStateMachine<any>) => void,
    storeBatchSave?: SaveEntityPatchFn
  ) {
    this.entityKey = entityKey;
    this.#onIdleCheck = onIdleCheck;
    this.#storeBatchSave = storeBatchSave;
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
    return (
      this.#fields.size === 0 &&
      this.#activeFields.size === 0 &&
      this.#queue.length === 0 &&
      !this.#batchMicrotaskScheduled
    );
  }

  enqueueSave(fieldName: string): Promise<void> {
    const machine = this.#fields.get(fieldName);
    if (!machine || (!this.#activeFields.has(fieldName) && !machine.canFlushNow())) {
      return Promise.resolve();
    }

    const promise = new Promise<void>((resolve) => {
      const list = this.#waiters.get(fieldName) ?? [];
      list.push(resolve);
      this.#waiters.set(fieldName, list);
    });

    if (!this.#activeFields.has(fieldName) && !this.#queue.includes(fieldName)) {
      this.#queue.push(fieldName);
    }

    const batchSaveFn = this.#resolveBatchSave(machine);
    if (batchSaveFn !== undefined) {
      this.#scheduleBatchPump();
    } else {
      this.#pump();
    }
    return promise;
  }

  disposeAll(): void {
    this.#queue.length = 0;
    this.#activeFields.clear();
    this.#batchMicrotaskScheduled = false;
    for (const fieldName of this.#waiters.keys()) {
      this.#resolveWaiters(fieldName);
    }
    this.#fields.clear();
  }

  #resolveBatchSave(machine: FieldStateMachine<any>): SaveEntityPatchFn | undefined {
    return machine.getOnSaveEntityPatch() ?? this.#storeBatchSave;
  }

  #scheduleBatchPump(): void {
    if (this.#activeFields.size > 0 || this.#batchMicrotaskScheduled) {
      return;
    }
    this.#batchMicrotaskScheduled = true;
    void Promise.resolve().then(() => {
      this.#batchMicrotaskScheduled = false;
      this.#pump();
    });
  }

  #pump(): void {
    if (this.#activeFields.size > 0) {
      return;
    }

    while (this.#queue.length > 0) {
      const headName = this.#queue[0]!;
      const headMachine = this.#fields.get(headName);
      if (!headMachine) {
        this.#queue.shift();
        this.#resolveWaiters(headName);
        continue;
      }

      const batchSaveFn = this.#resolveBatchSave(headMachine);
      if (batchSaveFn !== undefined) {
        if (this.#pumpBatchGroup(batchSaveFn)) {
          return;
        }
        continue;
      }

      this.#queue.shift();
      const inflight = headMachine.beginInflightSave();
      if (inflight === null) {
        this.#resolveWaiters(headName);
        this.#onIdleCheck(headMachine);
        continue;
      }

      this.#activeFields.add(headName);
      const onSave = headMachine.getOnSave();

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
            if (!this.#fields.has(headName)) {
              this.#finishUnregistered([headName]);
              return;
            }
            const settlement = headMachine.settleSaveSuccess(result);
            for (const [otherName, sibling] of this.#fields) {
              if (otherName !== headName) {
                sibling.onSiblingSavedVersion(result.newVersion);
              }
            }
            this.#activeFields.delete(headName);
            if (settlement.needsFollowUpSave) {
              if (!this.#queue.includes(headName)) {
                this.#queue.push(headName);
              }
            } else {
              this.#resolveWaiters(headName);
              this.#onIdleCheck(headMachine);
            }
            this.#pump();
          },
          (err: unknown) => {
            if (!this.#fields.has(headName)) {
              this.#finishUnregistered([headName]);
              return;
            }
            const action = headMachine.settleSaveFailure(err);
            this.#activeFields.delete(headName);
            if (action === "immediate-rebase") {
              if (!this.#queue.includes(headName)) {
                this.#queue.unshift(headName);
              }
            } else {
              this.#resolveWaiters(headName);
              this.#onIdleCheck(headMachine);
            }
            this.#pump();
          }
        );
      return;
    }
  }

  #pumpBatchGroup(batchSaveFn: SaveEntityPatchFn): boolean {
    const batchItems: BatchInflightItem[] = [];
    const deferredQueue: string[] = [];

    while (this.#queue.length > 0) {
      const candidateName = this.#queue.shift()!;
      const candidateMachine = this.#fields.get(candidateName);
      if (!candidateMachine) {
        this.#resolveWaiters(candidateName);
        continue;
      }
      if (this.#resolveBatchSave(candidateMachine) !== batchSaveFn) {
        deferredQueue.push(candidateName);
        continue;
      }
      const inflight = candidateMachine.beginInflightSave();
      if (inflight === null) {
        this.#resolveWaiters(candidateName);
        this.#onIdleCheck(candidateMachine);
        continue;
      }
      batchItems.push({ fieldName: candidateName, machine: candidateMachine, inflight });
    }

    if (deferredQueue.length > 0) {
      this.#queue.push(...deferredQueue);
    }
    if (batchItems.length === 0) {
      return false;
    }

    const patches: Record<string, unknown> = {};
    const activeNames = new Set<string>();
    let expectedVersion = batchItems[0]!.inflight.expectedVersion;
    for (const item of batchItems) {
      patches[item.fieldName] = item.inflight.sentValue;
      activeNames.add(item.fieldName);
      this.#activeFields.add(item.fieldName);
      if (item.inflight.expectedVersion > expectedVersion) {
        expectedVersion = item.inflight.expectedVersion;
      }
    }

    const clientMutationId = batchItems[0]!.inflight.clientMutationId;

    void Promise.resolve()
      .then(() =>
        batchSaveFn({
          entityKey: this.entityKey,
          patches,
          expectedVersion,
          clientMutationId,
        })
      )
      .then(
        (result) => {
          for (const name of activeNames) {
            this.#activeFields.delete(name);
          }
          let anyRegistered = false;
          for (const item of batchItems) {
            if (!this.#fields.has(item.fieldName)) {
              this.#resolveWaiters(item.fieldName);
              continue;
            }
            anyRegistered = true;
            const hasSavedVal =
              result.savedValues !== undefined &&
              Object.prototype.hasOwnProperty.call(result.savedValues, item.fieldName);
            const settlement = item.machine.settleSaveSuccess(
              hasSavedVal
                ? { newVersion: result.newVersion, savedValue: result.savedValues![item.fieldName] }
                : { newVersion: result.newVersion }
            );
            if (settlement.needsFollowUpSave) {
              if (!this.#queue.includes(item.fieldName)) {
                this.#queue.push(item.fieldName);
              }
            } else {
              this.#resolveWaiters(item.fieldName);
              this.#onIdleCheck(item.machine);
            }
          }
          if (anyRegistered) {
            for (const [otherName, sibling] of this.#fields) {
              if (!activeNames.has(otherName)) {
                sibling.onSiblingSavedVersion(result.newVersion);
              }
            }
          }
          this.#pump();
        },
        (err: unknown) => {
          for (const name of activeNames) {
            this.#activeFields.delete(name);
          }
          const rebaseFront: string[] = [];
          for (const item of batchItems) {
            if (!this.#fields.has(item.fieldName)) {
              this.#resolveWaiters(item.fieldName);
              continue;
            }
            const fieldErr = projectFieldError(err, item.fieldName);
            const action = item.machine.settleSaveFailure(fieldErr);
            if (action === "immediate-rebase") {
              if (!this.#queue.includes(item.fieldName)) {
                rebaseFront.push(item.fieldName);
              }
            } else {
              this.#resolveWaiters(item.fieldName);
              this.#onIdleCheck(item.machine);
            }
          }
          if (rebaseFront.length > 0) {
            this.#queue.unshift(...rebaseFront);
          }
          this.#pump();
        }
      );

    return true;
  }

  #finishUnregistered(fieldNames: readonly string[]): void {
    for (const name of fieldNames) {
      this.#activeFields.delete(name);
      this.#resolveWaiters(name);
    }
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
