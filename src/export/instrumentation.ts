import { LangfuseSpanProcessor } from '@langfuse/otel';
import { setLangfuseTracerProvider } from '@langfuse/tracing';
import { context, trace } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { CompressionAlgorithm } from '@opentelemetry/otlp-exporter-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  RandomIdGenerator,
  type IdGenerator,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

export interface CapturedExportResult {
  code: ExportResultCode;
  statusCode?: number;
  errorMessage?: string;
  spanCount: number;
}

export class CheckedSpanExporter implements SpanExporter {
  private results: CapturedExportResult[] = [];

  constructor(private readonly inner: SpanExporter) {}

  resetLastResult(): void {
    this.results = [];
  }

  consumeLastResult(): CapturedExportResult | null {
    if (this.results.length === 0) return null;
    const batch = this.results;
    this.results = [];

    const totalSpans = batch.reduce((sum, r) => sum + r.spanCount, 0);
    const failures = batch.filter((r) => r.code !== ExportResultCode.SUCCESS);
    if (failures.length === 0) {
      return {
        code: ExportResultCode.SUCCESS,
        statusCode: 200,
        spanCount: totalSpans,
      };
    }

    // Prioritize auth errors (401/403) > bad payload (400/422) > retryable
    const prioritized =
      failures.find((f) => f.statusCode === 401 || f.statusCode === 403) ??
      failures.find((f) => f.statusCode === 400 || f.statusCode === 422) ??
      failures[0]!;

    return {
      code: ExportResultCode.FAILED,
      statusCode: prioritized.statusCode,
      errorMessage: prioritized.errorMessage,
      spanCount: totalSpans,
    };
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans, (result) => {
      let statusCode: number | undefined;
      if (result.error && typeof result.error === 'object') {
        const errObj = result.error as { code?: unknown; statusCode?: unknown; message?: string };
        if (typeof errObj.code === 'number') {
          statusCode = errObj.code;
        } else if (typeof errObj.statusCode === 'number') {
          statusCode = errObj.statusCode;
        } else if (typeof errObj.message === 'string') {
          const m = /\b(400|401|403|404|422|429|500|502|503|504)\b/.exec(errObj.message);
          if (m?.[1]) statusCode = Number.parseInt(m[1], 10);
        }
      }

      this.results.push({
        code: result.code,
        statusCode: result.code === ExportResultCode.SUCCESS ? 200 : statusCode,
        errorMessage: result.error?.message,
        spanCount: spans.length,
      });
      resultCallback(result);
    });
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush?(): Promise<void> {
    if (typeof this.inner.forceFlush === 'function') {
      return this.inner.forceFlush();
    }
    return Promise.resolve();
  }
}

export class DeterministicIdGenerator implements IdGenerator {
  private readonly fallback = new RandomIdGenerator();
  private nextTraceId?: string;
  private nextSpanId?: string;

  withIds<T>(traceId: string | undefined, spanId: string | undefined, fn: () => T): T {
    const prevTrace = this.nextTraceId;
    const prevSpan = this.nextSpanId;
    if (traceId) this.nextTraceId = traceId;
    if (spanId) this.nextSpanId = spanId;
    try {
      return fn();
    } finally {
      this.nextTraceId = prevTrace;
      this.nextSpanId = prevSpan;
    }
  }

  generateTraceId(): string {
    if (this.nextTraceId) {
      const id = this.nextTraceId;
      this.nextTraceId = undefined;
      return id;
    }
    return this.fallback.generateTraceId();
  }

  generateSpanId(): string {
    if (this.nextSpanId) {
      const id = this.nextSpanId;
      this.nextSpanId = undefined;
      return id;
    }
    return this.fallback.generateSpanId();
  }
}

export interface OtelRuntime {
  provider: NodeTracerProvider;
  checkedExporter: CheckedSpanExporter;
  idGenerator: DeterministicIdGenerator;
  shutdown: () => Promise<void>;
}

export function createOtelRuntime(options: {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
  environment?: string;
  release?: string;
  customExporter?: SpanExporter;
}): OtelRuntime {
  const auth = Buffer.from(`${options.publicKey}:${options.secretKey}`).toString('base64');
  const url = `${options.baseUrl.replace(/\/+$/, '')}/api/public/otel/v1/traces`;

  const innerExporter =
    options.customExporter ??
    new OTLPTraceExporter({
      url,
      headers: {
        Authorization: `Basic ${auth}`,
      },
      compression: CompressionAlgorithm.GZIP,
      timeoutMillis: 30_000,
    });

  const checkedExporter = new CheckedSpanExporter(innerExporter);
  const idGenerator = new DeterministicIdGenerator();

  const spanProcessor = new LangfuseSpanProcessor({
    exporter: checkedExporter,
    publicKey: options.publicKey,
    secretKey: options.secretKey,
    baseUrl: options.baseUrl,
    environment: options.environment,
    release: options.release,
    flushAt: 15,
    flushInterval: 60,
    mediaUploadEnabled: false,
  });

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': 'antigravity',
      ...(options.release ? { 'service.version': options.release } : {}),
    }),
    spanProcessors: [spanProcessor],
    idGenerator,
  });

  provider.register();
  setLangfuseTracerProvider(provider);

  return {
    provider,
    checkedExporter,
    idGenerator,
    shutdown: async () => {
      setLangfuseTracerProvider(null);
      await provider.shutdown();
      trace.disable();
      context.disable();
    },
  };
}
