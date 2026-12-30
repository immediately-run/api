// ops.ts — the `ops` object: the operational data that must not be lost or rewritten (plan 07 §2).
// So far that is the flips value, the service tokens that were used up, and which repositories hold
// content from somebody else's session.
import type { OwnerSigned } from '@immediately-run/edge-auth';
import { checkFlips } from './flips';
import { type Flips, isStep } from './routes';
import { SealedObject } from './sealed';

export type Posted = { version: number } | 'not-signed' | 'malformed' | 'not-newer' | 'not-a-step';

export class Ops extends SealedObject {
  readonly className = 'Ops';

  readonly verbs = {
    /**
     * Take a newer flips value. It is checked here and not only in the Worker, because this
     * object is what remembers the highest version (R-ID-18). Posting the current one again
     * changes nothing.
     */
    postFlips: async (signed: OwnerSigned): Promise<Posted> => {
      const checked = await checkFlips(signed, this.env);
      if (typeof checked === 'string') return checked;
      // From here on nothing waits, so no other post comes between the comparison and the write.
      const { sql } = this.#tables();
      const [current] = sql.exec<{ version: number; document: string }>('SELECT version, document FROM flips').toArray();
      if (current && checked.version <= current.version) return signed.document === current.document ? { version: checked.version } : 'not-newer';
      // Only a value that this function took is ever in the table, so it can be read as one. The first
      // value has nothing before it: after a loss of this object the owner posts where things stand.
      if (current && !isStep((JSON.parse(current.document) as { routes: Flips }).routes, checked.routes)) return 'not-a-step';
      sql.exec('INSERT OR REPLACE INTO flips (one, version, document, signature) VALUES (1, ?, ?, ?)', checked.version, signed.document, signed.signature);
      return { version: checked.version };
    },

    /** The newest value with its signature, or null before the first post. */
    readFlips: (): OwnerSigned | null => {
      const [current] = this.#tables().sql.exec<{ document: string; signature: string }>('SELECT document, signature FROM flips').toArray();
      return current ?? null;
    },

    /** edge-auth's ReplayStore: true if `id` wasn't used before. */
    useToken: (id: string, keepUntil: number): boolean => {
      const { sql } = this.#tables();
      sql.exec('DELETE FROM used_tokens WHERE keep_until <= ?', Date.now());
      return sql.exec('INSERT OR IGNORE INTO used_tokens (id, keep_until) VALUES (?, ?)', id, keepUntil).rowsWritten > 0;
    },

    /**
     * Mark a repository for good (COLLABORATION_SESSIONS_SPEC §9.2). The number is GitHub's own, so a new
     * name doesn't lose the mark. The first mark stays, and no verb removes one.
     */
    markRepository: ({ provider, repositoryId }: { provider: 'github'; repositoryId: number }, reason: 'co-authored-by'): true => {
      if (provider !== 'github' || !Number.isSafeInteger(repositoryId) || reason !== 'co-authored-by') throw new Error('no such mark');
      this.#tables().sql.exec('INSERT OR IGNORE INTO repo_marks (repository, reason, marked_at) VALUES (?, ?, ?)', `${provider}:${repositoryId}`, reason, Date.now());
      return true;
    },
  };

  /** Made on the first real call, so a stranger who probes an id leaves nothing behind. */
  #tables(): DurableObjectStorage {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS flips (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, document TEXT NOT NULL, signature TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS used_tokens (id TEXT PRIMARY KEY, keep_until INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS repo_marks (repository TEXT PRIMARY KEY, reason TEXT NOT NULL, marked_at INTEGER NOT NULL) WITHOUT ROWID;
    `);
    return this.ctx.storage;
  }
}
