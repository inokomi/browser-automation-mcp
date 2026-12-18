export type ExecutionStatus = 'success' | 'error' | 'denied' | 'awaiting_confirmation' | 'info';
export type ExecutionKind = 'tool' | 'lifecycle' | 'security';

export interface ExecutionRecord {
  seq: number;
  timestamp: string;
  kind: ExecutionKind;
  status: ExecutionStatus;
  tool?: string;
  event?: string;
  sessionId?: string;
  tabId?: string;
  durationMs?: number;
  error?: { code: string; message: string };
  details?: Record<string, unknown>;
}

export interface ExecutionQuery {
  limit?: number;
  sessionId?: string;
  tool?: string;
  status?: ExecutionStatus;
  kind?: ExecutionKind;
}

/**
 * Bounded in-memory ring of recent execution records, queried by the
 * browser_get_logs tool and the logs resource. Records never contain secrets:
 * callers pass sanitized details only.
 */
export class ExecutionLog {
  private readonly records: ExecutionRecord[] = [];
  private seq = 0;

  constructor(private readonly capacity: number) {}

  add(record: Omit<ExecutionRecord, 'seq' | 'timestamp'> & { timestamp?: string }): ExecutionRecord {
    const full: ExecutionRecord = { ...record, seq: ++this.seq, timestamp: record.timestamp ?? new Date().toISOString() };
    this.records.push(full);
    if (this.records.length > this.capacity) this.records.splice(0, this.records.length - this.capacity);
    return full;
  }

  query(q: ExecutionQuery = {}): ExecutionRecord[] {
    const limit = Math.max(1, Math.min(q.limit ?? 50, this.capacity));
    const out: ExecutionRecord[] = [];
    for (let i = this.records.length - 1; i >= 0 && out.length < limit; i--) {
      const r = this.records[i]!;
      if (q.sessionId && r.sessionId !== q.sessionId) continue;
      if (q.tool && r.tool !== q.tool) continue;
      if (q.status && r.status !== q.status) continue;
      if (q.kind && r.kind !== q.kind) continue;
      out.push(r);
    }
    return out.reverse();
  }

  stats(): { total: number; byStatus: Record<string, number> } {
    const byStatus: Record<string, number> = {};
    for (const r of this.records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    return { total: this.seq, byStatus };
  }
}
