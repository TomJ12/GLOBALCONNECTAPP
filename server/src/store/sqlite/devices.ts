/** The registered phones (store/types.ts DeviceRegistry), over SQLite. One JSON document per phone, keyed by its id. */
import type { AuditInput, AuditWith, DeviceChallengeRecord, DeviceRecord, DeviceRegistry, SessionRecord, StepUpRecord } from '../types';
import type { Db } from './db';
import { writeAudit, type SqlTable } from './tables';

export class SqlDeviceKeys implements DeviceRegistry {
  constructor(
    private readonly db: Db,
    /** The tables a phone's use writes to, in the SAME transaction as the check that the phone is still registered. */
    private readonly tables: { sessions: SqlTable<SessionRecord>; stepUps: SqlTable<StepUpRecord>; challenges: SqlTable<DeviceChallengeRecord> },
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
  private drop(record: DeviceRecord): void {
    this.db.run('DELETE FROM device_keys WHERE key = ?', record.id);
    // What was asked of it, and what it was given, go with it.
    this.db.run("DELETE FROM device_challenges WHERE json_extract(data, '$.deviceId') = ?", record.id);
    this.db.run("DELETE FROM step_ups WHERE json_extract(data, '$.deviceId') = ?", record.id);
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
  async removeAll(userId: string, audit?: AuditWith<DeviceRecord[]>): Promise<DeviceRecord[]> {
    return this.db.tx(() => {
      const records = this.of(userId);
      for (const record of records) this.drop(record);
      if (records.length > 0) writeAudit(this.audit, audit, records);
      return records;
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
