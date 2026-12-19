// CK1 D27 and O7: the jobs the daemon opened and has not seen ended, and the keys of opens whose outcome is still unknown.
// After a crash or a kill no goodbye was sent: the host keeps such a chat 15 minutes before settling, and the user's
// credits stay held. At the next start each is reported to session/end. Job ids and idempotency keys only: no secret.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import type { CardService, ServiceAnswer } from './card-service';

/** Entries this old are dropped: a card chat lives four hours at most. */
export const JOB_MAX_AGE_MS = 4 * 3600_000;
const FOLLOW_UP_EVERY_MS = 60_000;
const FOLLOW_UP_TIMES = 10;

export function defaultStatePath(home: string = homedir()): string {
  return join(home, '.fabstir', 'card-sessions.json');
}

interface StateData { jobs: { jobId: string; openedAt: number }[]; pendingKeys: { idempotencyKey: string; since: number }[] }

function valid(d: any): d is StateData {
  return d && Array.isArray(d.jobs) && Array.isArray(d.pendingKeys)
    && d.jobs.every((j: any) => typeof j?.jobId === 'string' && /^\d{1,30}$/.test(j.jobId) && Number.isFinite(j.openedAt))
    && d.pendingKeys.every((k: any) => typeof k?.idempotencyKey === 'string' && Number.isFinite(k.since));
}

export class CardStateFile {
  private data: StateData = { jobs: [], pendingKeys: [] };
  /** The keys of opens out NOW (in memory, never written): the reporter never asks about, or ends, one (review round 2). */
  private readonly held = new Set<string>();

  hold(idempotencyKey: string): void { this.held.add(idempotencyKey); }
  release(idempotencyKey: string): void { this.held.delete(idempotencyKey); }
  isHeld(idempotencyKey: string): boolean { return this.held.has(idempotencyKey); }

  constructor(readonly path: string, private readonly log: (line: string) => void = (l) => console.error(l)) {}

  /**
   * Read the file (none is an empty state; one that is not ours is refused, never overwritten), then write it once: a
   * location that cannot be written refuses the start, before any money moves (review round 1).
   */
  load(): void {
    if (existsSync(this.path)) {
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(this.path, 'utf8')); } catch { parsed = undefined; }
      if (!valid(parsed)) throw new Error(`${this.path} is not a card state file; move it away and start again`);
      this.data = parsed;
    } else {
      this.data = { jobs: [], pendingKeys: [] };
    }
    this.save(true);
  }

  jobs(): { jobId: bigint; openedAt: number }[] {
    return this.data.jobs.map((j) => ({ jobId: BigInt(j.jobId), openedAt: j.openedAt }));
  }

  pendingKeys(): { idempotencyKey: string; since: number }[] {
    return this.data.pendingKeys.map((k) => ({ ...k }));
  }

  addJob(jobId: bigint, openedAt: number): void {
    if (this.data.jobs.some((j) => j.jobId === jobId.toString())) return;
    this.data.jobs.push({ jobId: jobId.toString(), openedAt });
    this.save();
  }

  removeJob(jobId: bigint): void {
    const before = this.data.jobs.length;
    this.data.jobs = this.data.jobs.filter((j) => j.jobId !== jobId.toString());
    if (this.data.jobs.length !== before) this.save();
  }

  addPendingKey(idempotencyKey: string, since: number): void {
    if (this.data.pendingKeys.some((k) => k.idempotencyKey === idempotencyKey)) return;
    this.data.pendingKeys.push({ idempotencyKey, since });
    this.save();
  }

  removePendingKey(idempotencyKey: string): void {
    const before = this.data.pendingKeys.length;
    this.data.pendingKeys = this.data.pendingKeys.filter((k) => k.idempotencyKey !== idempotencyKey);
    if (this.data.pendingKeys.length !== before) this.save();
  }

  /** After the start a failed write is logged and the record kept in memory: never thrown into a money path. */
  private save(strict = false): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.path);
    } catch (e: any) {
      if (strict) throw new Error(`${this.path} cannot be written (${e?.code ?? e?.message ?? e}); card mode needs it`);
      this.log(`[fabstir-card] the state file ${this.path} could not be written (${e?.code ?? e?.message ?? e}); kept in memory`);
    }
  }
}

export type EndOutcome = 'gone' | 'keep' | 'unreportable';

/** session/end's answers (node dev, addition a). */
export function classifyEnd(a: ServiceAnswer): EndOutcome {
  if (a.kind === 'no-answer') return 'keep';
  const reason = a.body.reason ?? a.body.error;
  if (a.status === 200) return a.body.status === 'settled' || a.body.status === 'ending' ? 'gone' : 'keep';
  if (a.status === 409) return reason === 'HOST_CANNOT' || reason === 'NOT_A_CHAT' ? 'gone' : 'keep';
  if (a.status === 404) return 'gone';
  if (a.status === 401) return 'unreportable';
  return 'keep';
}

export interface ReporterDeps {
  service: Pick<CardService, 'endSession' | 'sessionKey'>;
  cardKey: () => string;
  state: CardStateFile;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** What an earlier run left, taken before the server listens (review round 2). */
export interface StartSnapshot { jobs: { jobId: bigint; openedAt: number }[]; pendingKeys: { idempotencyKey: string; since: number }[] }

export class EndReporter {
  /** Jobs whose report answered "keep": asked again by retryKept. */
  private readonly kept = new Set<string>();
  /** Jobs whose report answered 401: asked again once this computer is connected again. */
  private readonly unreportable = new Set<string>();

  constructor(private readonly d: ReporterDeps) {}

  /** One session/end; gone removes the job from the state file. */
  async report(jobId: bigint): Promise<EndOutcome> {
    const outcome = classifyEnd(await this.d.service.endSession(this.d.cardKey(), jobId));
    const id = jobId.toString();
    if (outcome === 'gone') { this.d.state.removeJob(jobId); this.kept.delete(id); this.unreportable.delete(id); }
    else if (outcome === 'keep') { this.kept.add(id); this.unreportable.delete(id); }
    else { this.kept.delete(id); this.unreportable.add(id); }   // 401: not now; again after a reconnect, else dropped at four hours
    return outcome;
  }

  /** This computer was connected again (a new key): the jobs a 401 stopped are asked again. */
  reconnected(): void {
    for (const id of this.unreportable) this.kept.add(id);
    this.unreportable.clear();
  }

  /** Every few minutes while running: drop entries four hours old, ask again for the kept ones. */
  async retryKept(): Promise<void> {
    const now = this.d.now();
    for (const j of this.d.state.jobs()) {
      if (now - j.openedAt >= JOB_MAX_AGE_MS) { this.d.state.removeJob(j.jobId); this.kept.delete(j.jobId.toString()); }
    }
    for (const k of this.d.state.pendingKeys()) if (now - k.since >= JOB_MAX_AGE_MS) this.d.state.removePendingKey(k.idempotencyKey);
    const live = new Set(this.d.state.jobs().map((j) => j.jobId.toString()));
    for (const id of [...this.kept]) {
      if (!live.has(id)) { this.kept.delete(id); continue; }
      await this.report(BigInt(id));
    }
  }

  /** What the state file holds now: an earlier run's jobs and keys. Taken before the server listens. */
  snapshot(): StartSnapshot {
    return { jobs: this.d.state.jobs(), pendingKeys: this.d.state.pendingKeys() };
  }

  /**
   * At start, for the snapshot only (never a job or key this run made: review round 2). Each job is an orphan: reported.
   * Each pending key is asked once more: done → ended; none → forgotten; still pending or no answer (the service may be
   * down) → kept and followed up during the run; four hours old → dropped.
   */
  async startUp(snap: StartSnapshot): Promise<void> {
    const now = this.d.now();
    for (const j of snap.jobs) {
      if (now - j.openedAt >= JOB_MAX_AGE_MS) this.d.state.removeJob(j.jobId);
      else await this.report(j.jobId);
    }
    for (const k of snap.pendingKeys) {
      if (this.d.state.isHeld(k.idempotencyKey)) continue;   // an open of this run holds it
      if (now - k.since >= JOB_MAX_AGE_MS) { this.d.state.removePendingKey(k.idempotencyKey); continue; }
      const answer = await this.ask(k.idempotencyKey);
      if (answer.state === 'done') { await this.ended(answer.jobId); this.d.state.removePendingKey(k.idempotencyKey); }
      else if (answer.state === 'none') this.d.state.removePendingKey(k.idempotencyKey);
      else void this.followUp(k.idempotencyKey, 1).catch(() => undefined);
    }
  }

  /** O7: after giving up on an uncertain open. done → session/end; none → forget; pending → kept and asked again. */
  async followUp(idempotencyKey: string, first = 0): Promise<void> {
    for (let i = first; i <= FOLLOW_UP_TIMES; i++) {
      if (i > 0) await this.d.sleep(FOLLOW_UP_EVERY_MS);
      if (this.d.state.isHeld(idempotencyKey)) return;   // an open holds it again: never ask about (or end) a live one
      const answer = await this.ask(idempotencyKey);
      if (answer.state === 'done') { await this.ended(answer.jobId); this.d.state.removePendingKey(idempotencyKey); return; }
      if (answer.state === 'none') { this.d.state.removePendingKey(idempotencyKey); return; }
      this.d.state.addPendingKey(idempotencyKey, this.d.now());
    }
    // still pending after ten minutes: left in the file, asked once more at the next start
  }

  private async ask(idempotencyKey: string): Promise<{ state: 'none' } | { state: 'pending' } | { state: 'done'; jobId: bigint }> {
    try {
      return await this.d.service.sessionKey(this.d.cardKey(), idempotencyKey);
    } catch {
      return { state: 'pending' };   // not answered now: asked again
    }
  }

  private async ended(jobId: bigint): Promise<void> {
    this.d.state.addJob(jobId, this.d.now());
    await this.report(jobId);
  }
}
