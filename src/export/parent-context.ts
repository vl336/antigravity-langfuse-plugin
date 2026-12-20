import crypto from 'node:crypto';
import type { SpanContext } from '@opentelemetry/api';

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ALL_ZEROS_32 = '0'.repeat(32);
const ALL_ZEROS_16 = '0'.repeat(16);

export function parseTraceparent(header?: string): SpanContext | undefined {
  if (!header) return undefined;
  const match = TRACEPARENT_RE.exec(header.trim());
  if (!match) return undefined;
  const [, version, traceId, spanId, flags] = match;
  if (!version || !traceId || !spanId || !flags) return undefined;
  if (version.toLowerCase() === 'ff') return undefined;
  if (traceId === ALL_ZEROS_32 || spanId === ALL_ZEROS_16) return undefined;

  return {
    traceId: traceId.toLowerCase(),
    spanId: spanId.toLowerCase(),
    traceFlags: Number.parseInt(flags, 16) || 1,
    isRemote: true,
  };
}

export function resolveExternalParentContext(
  env: Record<string, string | undefined> = process.env,
): SpanContext | undefined {
  return (
    parseTraceparent(env.LANGFUSE_ANTIGRAVITY_TRACEPARENT) ??
    parseTraceparent(env.TRACEPARENT)
  );
}

export function deriveTraceId(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return hash === ALL_ZEROS_32 ? `1${hash.slice(1)}` : hash;
}

export function deriveSpanId(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return hash === ALL_ZEROS_16 ? `1${hash.slice(1)}` : hash;
}
