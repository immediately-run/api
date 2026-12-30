// verbs.ts — the verbs of the `ops` object about triggers, runs and tenants.
import { type Redelegation, type Rotation } from './asked';
import { importRows, type Imported, type Place } from './import';
import type { Outcome, OwnTrigger, Trigger } from './records';
import { newEndpointId, newRunToken, newSecret, runTokenId } from './secrets';
import { type Delivery, type Gone, type Leased, type TokenGrant, TriggerStore } from './store';

/** What a user of the tenant may see of it (TENANCY_SPEC R-TN-10). `name` is somebody's text. */
export interface TenantDisplay {
  kind: string;
  name: string;
}

/** `storage` makes the tables first. `changed` is called after every change to a run. */
export const triggerVerbs = (storage: () => DurableObjectStorage, changed: () => Promise<void>, place: () => Place) => {
  const store = () => new TriggerStore(storage());
  const then = async <T>(value: T): Promise<T> => {
    await changed();
    return value;
  };
  const minted = () => ({ secret: newSecret(), endpointId: newEndpointId() });
  return {
    readEndpoint: (endpointId: string) => store().endpoint(endpointId),
    deliver: (endpointId: string, delivery: Delivery) => then(store().deliver(endpointId, delivery)),

    createTrigger: (trigger: Trigger): boolean => (trigger.own ? store().createOwn(trigger as OwnTrigger) : store().createForTenant(trigger)),
    removeTrigger: (endpointId: string) => store().removeForTenant(endpointId),
    rotateTrigger: (endpointId: string, what: Rotation) => store().rotateForTenant(endpointId, what, minted(), Date.now()),

    listOwn: (ownerUid: string) => store().listOwn(ownerUid),
    removeOwn: (ownerUid: string, triggerId: string) => then(store().removeOwn(ownerUid, triggerId, Date.now())),
    rotateOwn: (ownerUid: string, triggerId: string, what: Rotation) => store().rotateOwn(ownerUid, triggerId, what, minted(), Date.now()),
    redelegate: (ownerUid: string, triggerId: string, next: Redelegation): Promise<OwnTrigger | Gone> => then(store().redelegate(ownerUid, triggerId, next, Date.now())),
    fire: (ownerUid: string, triggerId: string, payload: string) => then(store().fire(ownerUid, triggerId, { runId: crypto.randomUUID(), payload }, Date.now())),
    readRuns: (ownerUid: string, triggerId: string) => store().runs(ownerUid, triggerId),

    /** The run token leaves here once, with the run that it is for. */
    leaseRun: async (ownerUid: string): Promise<(Leased & { runToken: string }) | null> => {
      const runToken = newRunToken();
      const leased = store().lease(ownerUid, await runTokenId(runToken), Date.now());
      return then(leased && { ...leased, runToken });
    },
    completeRun: async (ownerUid: string, runId: string, runToken: string, outcome: Outcome): Promise<boolean> => {
      const tokenId = await runTokenId(runToken);
      return then(store().complete(ownerUid, runId, tokenId, outcome, Date.now()));
    },
    readRunToken: (tokenId: string): TokenGrant | null => store().grantOf(tokenId, Date.now()),

    readTenant: (tenantId: string): TenantDisplay | null => storage().sql.exec<{ kind: string; name: string }>('SELECT kind, name FROM tenants WHERE tenantId = ?', tenantId).toArray()[0] ?? null,

    importOps: async (manifest: unknown, page: string): Promise<Imported | 'refused' | 'not-frozen'> => then(await importRows(storage(), manifest, page, place())),
  };
};
