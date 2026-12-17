/** The registered phones (store/types.ts DeviceRegistry), over SQLite. One JSON document per phone, keyed by its id. */
import type { AuditInput, AuditWith, DeviceChallengeRecord, DeviceRecord, DeviceRegistry, RemoveAllAlso, RemovedAll, SessionRecord, StepUpRecord, UserRecord } from '../types';
import type { Db } from './db';
import { writeAudit, type SqlTable } from './tables';

export class SqlDeviceKeys implements DeviceRegistry {
  constructor(
    private readonly db: Db,
    /** The tables a phone's use writes to, in the SAME transaction as the check that the phone is still registered. */
    private readonly tables: { sessions: SqlTable<SessionRecord>; stepUps: SqlTable<StepUpRecord>; challenges: SqlTable<DeviceChallengeRecord> },
    /** The accounts: what removes every phone of a person (a new password, say) is written with the removal. */
    private readonly directory: { updateUserNow(id: string, change: (user: UserRecord) => UserRecord | null, audit?: AuditWith<UserRecord>): UserRecord | null },
    private readonly audit?: { appendNow(entry: AuditInput): void },
  ) {}

  private read(id: string): DeviceRecord | null {
    const row = this.db.get<{ data: string }>('SELECT data FROM device_keys WHERE key = ?', id);
    return row ? (JSON.parse(row.data) as DeviceRecord) : null;
  }
  private of(userId: string): DeviceRecord[] {
    return this.db
      .all<{ data: string }>("SELECT data FROM device_keys WHERE json_extract(data, '$.userId') = ? ORDER BY rowid", userId)
      .map((row) => JSON.parse(row.data) as DeviceRecord);
  }
  /** Ends these sessions, with the permissions given in them. Returns how many there were. In the caller's transaction. */
  private endSessions(where: string, ...params: string[]): number {
    const sessions = this.db.all<{ key: string; id: string }>(`SELECT key, json_extract(data, '$.id') AS id FROM sessions WHERE ${where}`, ...params);
    for (const session of sessions) {
      this.db.run('DELETE FROM sessions WHERE key = ?', session.key);
      this.db.run("DELETE FROM step_ups WHERE json_extract(data, '$.sessionId') = ?", session.id);
    }
    return sessions.length;
  }
  /** In the caller's transaction. Returns how many sessions ended with the phone. */
  private drop(record: DeviceRecord): number {
    this.db.run('DELETE FROM device_keys WHERE key = ?', record.id);
    // What was asked of it, and what it was given, go with it...
    this.db.run("DELETE FROM device_challenges WHERE json_extract(data, '$.deviceId') = ?", record.id);
    this.db.run("DELETE FROM step_ups WHERE json_extract(data, '$.deviceId') = ?", record.id);
    // ...and so does every session it opened: whoever holds the phone is signed out where it signed them in.
    return this.endSessions("json_extract(data, '$.deviceId') = ?", record.id);
  }

  async add(record: DeviceRecord, max: number, audit?: AuditWith<DeviceRecord>): Promise<'added' | 'limit' | 'duplicate'> {
    // Counted and written under one write lock: any number of enrolments at once cannot pass the limit together.
    return this.db.tx(() => {
      if (this.db.get("SELECT 1 FROM device_keys WHERE key = ? OR json_extract(data, '$.publicKey') = ?", record.id, record.publicKey)) return 'duplicate';
      if (this.of(record.userId).length >= max) return 'limit';
      this.db.run('INSERT INTO device_keys (key, data) VALUES (?, ?)', record.id, JSON.stringify(record));
      writeAudit(this.audit, audit, record);
      return 'added';
    });
  }
  async get(id: string): Promise<DeviceRecord | null> {
    return this.read(id);
  }
  async listFor(userId: string): Promise<DeviceRecord[]> {
    return this.of(userId);
  }
  async remove(id: string, userId: string, audit?: AuditWith<DeviceRecord>): Promise<DeviceRecord | null> {
    return this.db.tx(() => {
      const record = this.read(id);
      if (!record || record.userId !== userId) return null;
      this.drop(record);
      writeAudit(this.audit, audit, record);
      return record;
    });
  }
  async removeAll(userId: string, audit?: AuditWith<DeviceRecord[]>, also: RemoveAllAlso = {}): Promise<RemovedAll | null> {
    return this.db.tx(() => {
      // What caused it is written FIRST and in this transaction: either the account changes and the phones go, or neither.
      const user = also.change ? this.directory.updateUserNow(userId, also.change, also.userAudit) : null;
      if (also.change && !user) return null;
      const records = this.of(userId);
      let sessionsEnded = 0;
      // The session that is kept stops being a phone's BEFORE the phones go (or it would go with its phone). Its
      // owner has just proved the password and a code in it.
      if (typeof also.sessions === 'object') this.db.run("UPDATE sessions SET data = json_remove(data, '$.deviceId') WHERE json_extract(data, '$.userId') = ? AND json_extract(data, '$.id') = ?", userId, also.sessions.keep);
      for (const record of records) sessionsEnded += this.drop(record);
      if (also.sessions === 'all') {
        sessionsEnded += this.endSessions("json_extract(data, '$.userId') = ?", userId);
        this.db.run("DELETE FROM step_ups WHERE json_extract(data, '$.userId') = ?", userId);
        this.db.run("DELETE FROM challenges WHERE json_extract(data, '$.userId') = ?", userId);
      } else if (also.sessions) {
        this.db.run("DELETE FROM step_ups WHERE json_extract(data, '$.userId') = ? AND json_extract(data, '$.sessionId') <> ?", userId, also.sessions.keep);
        sessionsEnded += this.endSessions("json_extract(data, '$.userId') = ? AND json_extract(data, '$.id') <> ?", userId, also.sessions.keep);
        this.db.run("DELETE FROM challenges WHERE json_extract(data, '$.userId') = ?", userId);
      }
      if (records.length > 0) writeAudit(this.audit, audit, records);
      return { user, removed: records, sessionsEnded };
    });
  }
  async ask(key: string, record: DeviceChallengeRecord, max: number, now: number): Promise<void> {
    this.db.tx(() => {
      const waiting = this.db
        .all<{ key: string; data: string }>("SELECT key, data FROM device_challenges WHERE json_extract(data, '$.deviceId') = ? ORDER BY rowid", record.deviceId)
        .map((row) => ({ key: row.key, question: JSON.parse(row.data) as DeviceChallengeRecord }));
      const live: string[] = [];
      for (const item of waiting) {
        if (item.question.expiresAt <= now) this.db.run('DELETE FROM device_challenges WHERE key = ?', item.key);
        else if (item.question.purpose === record.purpose) live.push(item.key);
      }
      // The oldest make room: a phone is never told "too many", whoever has been asking in its name.
      for (const oldest of live.slice(0, Math.max(0, live.length - (max - 1)))) this.db.run('DELETE FROM device_challenges WHERE key = ?', oldest);
      this.tables.challenges.putNow(key, record);
    });
  }
  /** The phone as it is NOW, marked as used: null if it is no longer this person's. In the caller's transaction. */
  private used(deviceId: string, userId: string, at: number): DeviceRecord | null {
    const record = this.read(deviceId);
    if (!record || record.userId !== userId) return null;
    const next = { ...record, lastUsedAt: at };
    this.db.run('UPDATE device_keys SET data = ? WHERE key = ?', JSON.stringify(next), deviceId);
    return next;
  }
  async signIn(deviceId: string, userId: string, at: number, sessionKey: string, session: SessionRecord): Promise<boolean> {
    return this.db.tx(() => {
      if (!this.used(deviceId, userId, at)) return false;
      this.tables.sessions.putNow(sessionKey, session);
      return true;
    });
  }
  async stepUp(deviceId: string, userId: string, at: number, sessionKey: string, grantKey: string, grant: StepUpRecord): Promise<boolean> {
    return this.db.tx(() => {
      // The session the permission is for must still be there: one that was ended a moment ago gets nothing.
      const session = this.tables.sessions.getNow(sessionKey);
      if (!session || session.id !== grant.sessionId || session.userId !== userId) return false;
      if (!this.used(deviceId, userId, at)) return false;
      this.tables.stepUps.putNow(grantKey, grant);
      return true;
    });
  }
}
