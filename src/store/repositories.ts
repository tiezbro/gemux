import { z, type ZodType } from 'zod';
import type { PageState, PageStore } from '../browser/pages.js';
import { redact } from '../sandbox/redactor.js';
import { delegationState, turnState, type DelegationState, type TurnState } from '../core/states.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { fault, health, openSqlite } from './sqlite.js';
import { TreeReservation } from './ownership.js';

function statusOf<T extends string>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw fault('INVALID_STATUS');
  return result.data;
}

type Row = Record<string, SQLOutputValue>;
type Data = Record<string, unknown>;

export interface Snapshot {
  snapshot_id: string;
  delegation_id: string;
  stage_id?: string;
  operation_id: string;
  status: string;
  data: unknown;
}

interface AuditInput {
  binding_id?: string;
  delegation_id?: string;
  operation_id?: string;
  stage_id?: string;
  kind: string;
  data?: unknown;
}

export interface AuditEvent extends AuditInput {
  event_id: number;
  binding_id: string;
  phase: 'intent' | 'event' | 'result';
  created_at: number;
}

interface Intent {
  delegation_id: string;
  operation_id: string;
  stage_id?: string;
  kind: string;
  signature: string;
  data?: unknown;
}

export interface Operation extends Intent {
  finished: boolean;
  result?: unknown;
}

const operations = `
  SELECT i.*, r.data AS result FROM audit_logs i
  LEFT JOIN audit_logs r ON r.delegation_id = i.delegation_id
    AND r.operation_id = i.operation_id AND r.phase = 'result'
  WHERE i.phase = 'intent'`;

function operationRecord(row: Row): Operation {
  return {
    delegation_id: String(row.delegation_id),
    operation_id: String(row.operation_id),
    stage_id: row.stage_id === null ? undefined : String(row.stage_id),
    kind: String(row.kind),
    signature: String(row.signature),
    data: JSON.parse(String(row.data)),
    finished: row.result !== null,
    result: row.result === null ? undefined : JSON.parse(String(row.result)),
  };
}

interface Issue<T> {
  delegation_id: string;
  role: string;
  expires_at: number;
  data: T;
}

export interface Turn<T = Data> extends Issue<T> {
  stage_id: string;
  version: number;
  status: TurnState;
  revoked: boolean;
}

function turnRecord<T>(row: Row): Turn<T> {
  return {
    stage_id: String(row.stage_id),
    delegation_id: String(row.delegation_id),
    role: String(row.role),
    expires_at: Number(row.expires_at),
    version: Number(row.version),
    status: statusOf(turnState, row.status),
    revoked: row.revoked_at !== null,
    data: JSON.parse(String(row.data)),
  };
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

const pageState = z.strictObject({
  mode: z.enum(['task', 'chat']).optional(),
  archived: z.boolean(),
  pending: z.boolean().optional(),
  chatId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
    .refine(id => !/^[a-f0-9]{64}$/i.test(id) && redact(id) === id).optional(),
});

function checkedPage(value: unknown): PageState {
  const parsed = pageState.safeParse(value);
  if (!parsed.success) throw fault('INVALID_PAGE_STATE');
  return parsed.data;
}

interface Original<D> {
  delegation_id: string;
  binding_id: string;
  caller: string;
  signature: string;
  status?: DelegationState;
  data: D;
}

export interface Delegation<D = Data> extends Original<D> {
  tree_id: string;
  status: DelegationState;
  version: number;
  writer: boolean;
}

function delegationRecord<D>(row: Row): Delegation<D> {
  return {
    delegation_id: String(row.delegation_id),
    binding_id: String(row.binding_id),
    tree_id: String(row.tree_id),
    caller: String(row.caller),
    signature: String(row.signature),
    status: statusOf(delegationState, row.status),
    version: Number(row.version),
    writer: Boolean(row.writer),
    data: JSON.parse(String(row.data)),
  };
}

export interface Binding {
  binding_id: string;
  identity: string;
  tree_id: string;
  generation: number;
  completed: number;
  active: boolean;
  data: unknown;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function bindingRecord(row?: Row): Binding | undefined {
  if (!row) return;
  return {
    binding_id: String(row.binding_id),
    identity: String(row.identity),
    tree_id: String(row.tree_id),
    generation: Number(row.generation),
    completed: Number(row.completed),
    active: Boolean(row.active),
    data: JSON.parse(String(row.data)),
  };
}

export class Store<D = Data, T = Data> {
  private readonly db;
  private readonly storage;
  private closed = false;
  private depth = 0;

  constructor(stateDir: string) {
    this.storage = openSqlite(stateDir);
    this.db = this.storage.db;
  }

  health() {
    return health(this.db);
  }

  close() {
    if (!this.closed) this.storage.close();
    this.closed = true;
  }

  /** Compose synchronous state changes. External work always runs between commits. */
  transaction<R>(change: () => R): R {
    const nested = this.depth > 0;
    const point = 'save_' + this.depth;
    this.db.exec(nested ? `SAVEPOINT ${point}` : 'BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = change();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw fault('ASYNC_TRANSACTION');
      }
      this.db.exec(nested ? `RELEASE ${point}` : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? `ROLLBACK TO ${point}; RELEASE ${point}` : 'ROLLBACK');
      throw error;
    } finally {
      this.depth--;
    }
  }

  // Node 22.5.0's get() yields a row of nulls for no match.
  private one(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).all(...values)[0];
  }

  current(identity: string) {
    return bindingRecord(this.one('SELECT * FROM sessions WHERE identity = ? AND active = 1', identity));
  }

  binding(binding_id: string) {
    return bindingRecord(this.one('SELECT * FROM sessions WHERE binding_id = ?', binding_id));
  }

  // Use the existing (phase, delegation_id, operation_id) index for binding-only
  // events. A session reset never overwrites an older generation's evidence.
  readonly pages: PageStore = {
    load: binding_id => {
      const row = this.one(`SELECT data FROM audit_logs WHERE phase = 'event' AND delegation_id IS NULL
        AND operation_id = ? AND kind = 'page_state' AND binding_id = ? ORDER BY event_id DESC LIMIT 1`,
      'page:' + binding_id, binding_id);
      return row && checkedPage(JSON.parse(String(row.data)));
    },
    save: (binding_id, state) => this.transaction(() => {
      const data = checkedPage(state);
      if (!this.one('SELECT 1 FROM sessions WHERE binding_id = ?', binding_id)) throw fault('BINDING_CONFLICT');
      if (data.chatId !== undefined && this.pages.load(binding_id)?.chatId !== data.chatId) {
        const operation_id = 'chat:' + digest(data.chatId);
        const claimed = this.one(`SELECT 1 FROM audit_logs WHERE phase = 'event'
          AND delegation_id IS NULL AND operation_id = ? AND kind = 'page_owner' LIMIT 1`, operation_id);
        // Keep the claim even when a deleted conversation needs a new chat.
        if (claimed) throw fault('PAGE_CONFLICT');
        this.append({ binding_id, operation_id, kind: 'page_owner' }, 'event');
      }
      this.append({ binding_id, kind: 'page_state', operation_id: 'page:' + binding_id, data }, 'event');
    }),
  };

  private newBinding(identity: string, tree: string, generation: number, data: unknown) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO sessions
      (binding_id, identity, tree_id, generation, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, identity, tree, generation, json(data), Date.now());
    return this.binding(id)!;
  }

  bind({ identity, tree_id, data }: { identity: string; tree_id: string; data?: unknown }) {
    return this.transaction(() => {
      const current = this.current(identity);
      if (current && current.tree_id !== tree_id) throw fault('BINDING_CONFLICT');
      return current ?? this.newBinding(identity, tree_id, 1, data);
    });
  }

  reset(binding_id: string, data?: unknown) {
    return this.transaction(() => {
      const previous = this.binding(binding_id);
      if (!previous?.active) throw fault('BINDING_CONFLICT');
      this.db.prepare('UPDATE sessions SET active = 0, updated_at = ? WHERE binding_id = ?')
        .run(Date.now(), binding_id);
      return this.newBinding(previous.identity, previous.tree_id, previous.generation + 1, data);
    });
  }

  countCompleted(binding_id: string) {
    const changed = this.db.prepare(`UPDATE sessions SET completed = completed + 1, updated_at = ?
      WHERE binding_id = ?`).run(Date.now(), binding_id);
    if (!changed.changes) throw fault('BINDING_CONFLICT');
    return this.binding(binding_id)!;
  }

  delegation(delegation_id: string) {
    const row = this.one('SELECT * FROM delegations WHERE delegation_id = ?', delegation_id);
    return row && delegationRecord<D>(row);
  }

  delegations() {
    return this.db.prepare('SELECT * FROM delegations ORDER BY rowid').all().map(delegationRecord<D>);
  }

  delegationCounts(since: number) {
    const row = this.one(`SELECT
      count(*) FILTER (WHERE status = 'active') AS active,
      count(*) FILTER (WHERE status = 'queued') AS queued,
      count(*) FILTER (WHERE status IN ('waiting','recovering')) AS waiting,
      count(*) FILTER (WHERE status = 'completed') AS completed,
      count(*) FILTER (WHERE status = 'completed' AND updated_at >= ? AND NOT EXISTS (
        SELECT 1 FROM audit_logs a WHERE a.delegation_id = d.delegation_id AND a.created_at < ?
          AND a.phase = 'event' AND a.kind IN ('finished','delivery')
      )) AS today
      FROM delegations d`, since, since)!;
    return {
      active: Number(row.active), queued: Number(row.queued), waiting: Number(row.waiting),
      completed: Number(row.completed), today: Number(row.today),
    };
  }

  recentDelegations(id?: string) {
    // Audit events, not the last row update, delimit the actual stage.
    // Historical jobs may have neither event.
    const fields = `SELECT d.*, (
      SELECT t.status FROM turns t WHERE t.delegation_id = d.delegation_id ORDER BY t.rowid DESC LIMIT 1
    ) AS stage, (
      SELECT min(a.created_at) FROM audit_logs a WHERE a.delegation_id = d.delegation_id
        AND a.phase = 'event' AND a.kind = 'stage_started'
    ) AS started_at, (
      SELECT min(a.created_at) FROM audit_logs a WHERE a.delegation_id = d.delegation_id
        AND a.phase = 'event' AND a.kind IN ('finished','delivery','cancelled')
    ) AS finished_at, (
      SELECT w.delegation_id FROM delegations w WHERE w.tree_id = d.tree_id AND w.writer = 1
        AND d.status = 'queued' AND d.writer = 0
    ) AS tree_writer FROM delegations d`;
    const rows = id === undefined
      ? this.db.prepare(fields + ' ORDER BY d.updated_at DESC, d.rowid DESC LIMIT 200').all()
      : this.db.prepare(fields + ' WHERE d.delegation_id = ?').all(id);
    return rows.map(row => ({
      ...delegationRecord<D>(row), created_at: Number(row.created_at), updated_at: Number(row.updated_at),
      stage: row.stage === null ? undefined : String(row.stage),
      started_at: row.started_at === null ? undefined : Number(row.started_at),
      finished_at: row.finished_at === null ? undefined : Number(row.finished_at),
      tree_writer: row.tree_writer === null ? undefined : String(row.tree_writer),
    }));
  }

  /** Never return a host session name, chat identifier or task payload to settings. */
  recentSessions() {
    return this.db.prepare(`WITH recent AS (
      SELECT s.binding_id, s.identity, max(d.updated_at) AS updated_at, d.rowid AS delegation_row
      FROM sessions s JOIN delegations d ON d.binding_id = s.binding_id
      WHERE s.active = 1 GROUP BY s.binding_id ORDER BY updated_at DESC LIMIT 200
    ) SELECT r.identity, r.updated_at, json_extract(d.data, '$.agent') AS agent,
      json_extract(d.data, '$.workspace') AS workspace, (
        SELECT json_extract(p.data, '$.archived') FROM audit_logs p
        WHERE p.phase = 'event' AND p.delegation_id IS NULL AND p.operation_id = 'page:' || r.binding_id
          AND p.kind = 'page_state' AND p.binding_id = r.binding_id ORDER BY p.event_id DESC LIMIT 1
      ) AS archived
      FROM recent r JOIN delegations d ON d.rowid = r.delegation_row
      WHERE json_extract(d.data, '$.scope') IS NULL
        AND json_extract(d.data, '$.session') NOT LIKE 'isolated-%'
        AND json_extract(d.data, '$.identity') = r.identity ORDER BY r.updated_at DESC`).all()
      .filter(row => typeof row.agent === 'string' && typeof row.workspace === 'string' &&
        /^[a-f0-9]{64}$/.test(String(row.identity)))
      .map(row => ({
        id: String(row.identity), agent: String(row.agent), workspace: String(row.workspace),
        updated_at: Number(row.updated_at), archived: row.archived === null ? undefined : Boolean(row.archived),
      }));
  }

  activity(id: string) {
    return this.db.prepare(`SELECT kind, phase, created_at FROM audit_logs
      WHERE delegation_id = ? ORDER BY event_id DESC LIMIT 100`).all(id).reverse().map(row => ({
      time: Number(row.created_at), kind: String(row.kind), phase: String(row.phase),
    }));
  }

  createDelegation(input: Original<D>) {
    return this.transaction(() => {
      const { delegation_id, binding_id, caller, signature, status = 'queued', data } = input;
      statusOf(delegationState, status);
      const record = this.delegation(delegation_id);
      if (record) {
        if (record.binding_id !== binding_id || record.caller !== caller || record.signature !== signature) {
          throw fault('DELEGATION_CONFLICT');
        }
        return { fresh: false, record };
      }
      const binding = this.binding(binding_id);
      if (!binding?.active) throw fault('BINDING_CONFLICT');
      const now = Date.now();
      this.db.prepare(`INSERT INTO delegations
        (delegation_id, binding_id, tree_id, caller, signature, status, data, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(delegation_id, binding_id, binding.tree_id, caller, signature, status, json(data), now, now);
      return { fresh: true, record: this.delegation(delegation_id)! };
    });
  }

  updateDelegation(id: string, version: number, patch: { status?: DelegationState; data?: D }) {
    if (patch.status !== undefined) statusOf(delegationState, patch.status);
    const changed = this.db.prepare(`UPDATE delegations
      SET version = version + 1, status = coalesce(?, status), data = coalesce(?, data), updated_at = ?
      WHERE delegation_id = ? AND version = ?`)
      .run(patch.status ?? null, patch.data === undefined ? null : json(patch.data), Date.now(), id, version);
    if (!changed.changes) throw fault('VERSION_CONFLICT');
    return this.delegation(id)!;
  }

  private writer(id: string) {
    if (this.depth) throw fault('EXTERNAL_ACTION_IN_TRANSACTION');
    const task = this.delegation(id);
    if (!task) throw fault('UNKNOWN_DELEGATION');
    const lease = new TreeReservation(this.storage.dir, task.tree_id, task.binding_id, id);
    if (task.writer && !lease.owns()) throw fault('WRITER_CONFLICT');
    return { task, lease };
  }

  // Reserve before granting in SQLite. Revoke in SQLite before releasing.
  // A crash between either pair leaves the tree protected for reconciliation.
  acquireWriter(id: string): boolean {
    const { task, lease } = this.writer(id);
    if (task.writer) return true;
    if (this.one('SELECT 1 FROM delegations WHERE tree_id = ? AND writer = 1', task.tree_id)) return false;
    if (!lease.reserve()) return false;
    this.db.prepare('UPDATE delegations SET writer = 1 WHERE delegation_id = ?').run(id);
    return true;
  }

  releaseWriter(id: string) {
    const { task, lease } = this.writer(id);
    if (!task.writer && !lease.owns()) return;
    this.db.prepare('UPDATE delegations SET writer = 0 WHERE delegation_id = ?').run(id);
    lease.release();
  }

  issueTurn({ delegation_id, role, expires_at, data }: Issue<T>) {
    const stage = randomUUID();
    const turn_id = 'turn_' + randomBytes(16).toString('hex');
    this.db.prepare(`INSERT INTO turns
      (stage_id, delegation_id, token_hash, role, status, expires_at, data)
      VALUES (?, ?, ?, ?, 'running', ?, ?)`)
      .run(stage, delegation_id, digest(turn_id), role, expires_at, json(data));
    return { turn_id, record: this.stage(stage) };
  }

  private stage(id: string) {
    return turnRecord<T>(this.one('SELECT * FROM turns WHERE stage_id = ?', id)!);
  }

  turn(turn_id: string) {
    const row = this.one(`SELECT * FROM turns WHERE token_hash = ? AND revoked_at IS NULL
      AND expires_at > ? AND status IN ('running','verifying')`, digest(turn_id), Date.now());
    return row && turnRecord<T>(row);
  }

  turns(delegation_id: string) {
    return this.db.prepare('SELECT * FROM turns WHERE delegation_id = ? ORDER BY rowid')
      .all(delegation_id).map(turnRecord<T>);
  }

  updateTurn(id: string, version: number, patch: { status?: TurnState; data?: T }) {
    if (patch.status !== undefined) statusOf(turnState, patch.status);
    const changed = this.db.prepare(`UPDATE turns
      SET version = version + 1, status = coalesce(?, status), data = coalesce(?, data)
      WHERE stage_id = ? AND version = ? AND revoked_at IS NULL AND expires_at > ?
      AND status IN ('running','verifying')`)
      .run(patch.status ?? null, patch.data === undefined ? null : json(patch.data), id, version, Date.now());
    if (!changed.changes) throw fault('VERSION_CONFLICT');
    return this.stage(id);
  }

  revokeTurn(stage_id: string) {
    this.db.prepare(`UPDATE turns SET revoked_at = ?, version = version + 1
      WHERE stage_id = ? AND revoked_at IS NULL`).run(Date.now(), stage_id);
  }

  private append(event: AuditInput, phase: AuditEvent['phase'], signature?: string) {
    const { delegation_id, binding_id, stage_id, operation_id, kind, data } = event;
    this.db.prepare(`INSERT INTO audit_logs
      (binding_id, delegation_id, stage_id, operation_id, kind, phase, signature, data, created_at)
      VALUES (coalesce(?, (SELECT binding_id FROM delegations WHERE delegation_id = ?)),
        ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(binding_id ?? null, delegation_id ?? null, delegation_id ?? null, stage_id ?? null,
        operation_id ?? null, kind, phase, signature ?? null, json(data), Date.now());
  }

  audit(event: AuditInput) {
    if (event.kind === 'page_state' || event.kind === 'page_owner') throw fault('RESERVED_AUDIT_KIND');
    this.append(event, 'event');
  }

  events(delegation_id: string): AuditEvent[] {
    return this.db.prepare('SELECT * FROM audit_logs WHERE delegation_id = ? ORDER BY event_id')
      .all(delegation_id).map(row => ({
        event_id: Number(row.event_id),
        binding_id: String(row.binding_id),
        delegation_id,
        operation_id: row.operation_id === null ? undefined : String(row.operation_id),
        stage_id: row.stage_id === null ? undefined : String(row.stage_id),
        kind: String(row.kind),
        phase: row.phase as AuditEvent['phase'],
        created_at: Number(row.created_at),
        data: JSON.parse(String(row.data)),
      }));
  }

  operation(delegation_id: string, operation_id: string) {
    const row = this.one(operations + ' AND i.delegation_id = ? AND i.operation_id = ?',
      delegation_id, operation_id);
    return row && operationRecord(row);
  }

  pending() {
    return this.db.prepare(operations + ' AND r.event_id IS NULL ORDER BY i.event_id')
      .all().map(operationRecord);
  }

  beginOperation(input: Intent) {
    return this.transaction(() => {
      const record = this.operation(input.delegation_id, input.operation_id);
      if (record) {
        if (record.signature !== input.signature || record.kind !== input.kind ||
            record.stage_id !== input.stage_id) throw fault('OPERATION_CONFLICT');
        return { fresh: false, record };
      }
      this.append(input, 'intent', input.signature);
      return { fresh: true, record: this.operation(input.delegation_id, input.operation_id)! };
    });
  }

  finishOperation(delegation_id: string, operation_id: string, result: unknown) {
    return this.transaction(() => {
      const record = this.operation(delegation_id, operation_id);
      if (!record) throw fault('UNKNOWN_OPERATION');
      if (record.finished) {
        if (!isDeepStrictEqual(record.result, JSON.parse(json(result)))) throw fault('OPERATION_CONFLICT');
        return record;
      }
      this.append({ ...record, data: result }, 'result');
      return this.operation(delegation_id, operation_id)!;
    });
  }

  saveSnapshot(snapshot: Snapshot) {
    const { snapshot_id, delegation_id, stage_id, operation_id, status, data } = snapshot;
    const changed = this.db.prepare(`INSERT INTO snapshots
      (snapshot_id, delegation_id, stage_id, operation_id, status, data) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(snapshot_id) DO UPDATE SET status = excluded.status, data = excluded.data
      WHERE snapshots.delegation_id = excluded.delegation_id
        AND snapshots.stage_id IS excluded.stage_id AND snapshots.operation_id = excluded.operation_id`)
      .run(snapshot_id, delegation_id, stage_id ?? null, operation_id, status, json(data));
    if (!changed.changes) throw fault('SNAPSHOT_CONFLICT');
  }

  snapshots(delegation_id: string): Snapshot[] {
    return this.db.prepare('SELECT * FROM snapshots WHERE delegation_id = ? ORDER BY rowid')
      .all(delegation_id).map(row => ({
        snapshot_id: String(row.snapshot_id),
        delegation_id,
        stage_id: row.stage_id === null ? undefined : String(row.stage_id),
        operation_id: String(row.operation_id),
        status: String(row.status),
        data: JSON.parse(String(row.data)),
      }));
  }
}
