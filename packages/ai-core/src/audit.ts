/**
 * Append-only audit log with an injectable sink.
 *
 * The default sink is in-memory; hosts wire it to a local append-only file or
 * the IDE's output channel. Tests use the in-memory sink.
 */

import type { AuditEvent } from './ide.ts';
import { redactSecrets } from './redact.ts';

export interface AuditSink {
  write(event: AuditEvent): void;
}

export class InMemoryAuditSink implements AuditSink {
  readonly events: AuditEvent[] = [];
  write(event: AuditEvent): void {
    this.events.push(event);
  }
}

export class AppendOnlyAuditLog {
  private readonly sink: AuditSink;
  constructor(sink: AuditSink) {
    this.sink = sink;
  }

  record(event: Omit<AuditEvent, 'timestamp'> & { timestamp?: string }): AuditEvent {
    const full: AuditEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
      // Defense in depth: never let raw secrets reach the sink.
      summary: redactSecrets(event.summary),
    };
    this.sink.write(full);
    return full;
  }
}
