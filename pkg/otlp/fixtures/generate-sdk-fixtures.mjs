#!/usr/bin/env node
/**
 * Generates deterministic OpenTelemetry OTLP Protobuf (.pb), OTLP JSON (.json),
 * and independent expected-output (.expected.json) fixtures for all three signals
 * (traces, logs, metrics) by driving the pinned OpenTelemetry JS SDK providers
 * and in-memory exporters:
 *   - Traces:  TracerProvider + SimpleSpanProcessor + InMemorySpanExporter
 *   - Logs:    LoggerProvider + SimpleLogRecordProcessor + InMemoryLogRecordExporter
 *   - Metrics: MeterProvider + PeriodicExportingMetricReader + InMemoryMetricExporter
 * and serializing the captured SDK outputs through @opentelemetry/otlp-transformer
 * (Protobuf*Serializer and Json*Serializer).
 *
 * Usage:
 *   cd pkg/otlp/fixtures/generator && npm ci --ignore-scripts
 *   node pkg/otlp/fixtures/generate-sdk-fixtures.mjs
 *
 * The generated binary .pb, .json, and .expected.json files are committed so
 * Blood tests run offline in CI with zero network access.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createTraceState,
  ROOT_CONTEXT,
  SeverityNumber,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  ValueType,
} from './generator/node_modules/@opentelemetry/api/dist/index.mjs';
import { resourceFromAttributes } from './generator/node_modules/@opentelemetry/resources/dist/index.mjs';
import {
  InMemorySpanExporter,
  SamplingDecision,
  SimpleSpanProcessor,
  TracerProvider,
} from './generator/node_modules/@opentelemetry/sdk-trace/dist/index.mjs';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from './generator/node_modules/@opentelemetry/sdk-logs/dist/index.mjs';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from './generator/node_modules/@opentelemetry/sdk-metrics/dist/index.mjs';
import {
  JsonLogsSerializer,
  JsonMetricsSerializer,
  JsonTraceSerializer,
  ProtobufLogsSerializer,
  ProtobufMetricsSerializer,
  ProtobufTraceSerializer,
} from './generator/node_modules/@opentelemetry/otlp-transformer/dist/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_URL = 'https://opentelemetry.io/schemas/1.28.0';

function hrToNsString(hr) {
  return (BigInt(hr[0]) * 1_000_000_000n + BigInt(hr[1])).toString();
}

function sha256Hex(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function makeResource(serviceName, serviceVersion) {
  return resourceFromAttributes(
    {
      'service.name': serviceName,
      'service.version': serviceVersion,
      'bdev.project_id': 'proj_checkout',
      'bdev.run_id': 'run_sdk_01',
    },
    { schemaUrl: SCHEMA_URL },
  );
}

async function generateTraceFixtures() {
  const resource = makeResource('checkout-api', '2.1.0');
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const rootSpanId = '00f067aa0ba902b7';
  const childSpanId = '00f067aa0ba902b8';
  const linkedTraceId = '5bf92f3577b34da6a3ce929d0e0e4737';
  const linkedSpanId = '11f067aa0ba902c8';

  const blobBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

  const rootStart = [1735200000, 123456789];
  const rootEnd = [1735200000, 185456789];
  const eventTime = [1735200000, 150000000];
  const childStart = [1735200000, 140000000];
  const childEnd = [1735200000, 175000000];

  const spanIds = [rootSpanId, childSpanId];
  let spanIdIndex = 0;

  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    resource,
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    // Allow 11 attributes per span so the 12th attribute on the root span is
    // dropped by the SDK itself, producing droppedAttributesCount = 1.
    spanLimits: { attributeCountLimit: 11 },
    idGenerator: {
      generateTraceId: () => traceId,
      generateSpanId: () => {
        if (spanIdIndex >= spanIds.length) {
          throw new Error('Unexpected extra span generated');
        }
        return spanIds[spanIdIndex++];
      },
    },
    sampler: {
      shouldSample: (_ctx, _tid, spanName) => ({
        decision: SamplingDecision.RECORD_AND_SAMPLED,
        traceState: spanName === 'POST /v1/orders' ? createTraceState('bdev=1,vendor=ok') : undefined,
      }),
      toString: () => 'DeterministicFixtureSampler',
    },
  });

  const tracer = provider.getTracer('@bdev/otel-sdk-fixture', '0.303.0', { schemaUrl: SCHEMA_URL });

  const rootSpan = tracer.startSpan(
    'POST /v1/orders',
    {
      kind: SpanKind.SERVER,
      startTime: rootStart,
      attributes: {
        'http.request.method': 'POST',
        'http.route': '/v1/orders',
        'http.response.status_code': 201,
        'url.full': 'https://admin:CANARY_URL_PASS@api.local:8443/v1/orders?token=CANARY_QUERY_SECRET#CANARY_FRAG',
        'http.request.header.authorization': 'Bearer CANARY_AUTH_TOKEN_999',
        'http.request.header.cookie': 'session=CANARY_COOKIE_SECRET',
        'http.request.header.user-agent': 'bdev-fixture-client/1.0',
        'custom.flags': [true, false],
        'custom.retries': [1, 2, 3],
        'custom.ratio': 0.75,
        'custom.blob': blobBytes,
        'custom.dropped_overflow': 'dropped-by-sdk-attribute-limit',
      },
      links: [
        {
          context: {
            traceId: linkedTraceId,
            spanId: linkedSpanId,
            traceFlags: TraceFlags.SAMPLED,
            isRemote: true,
          },
          attributes: {
            'link.reason': 'async_origin',
          },
        },
      ],
    },
    ROOT_CONTEXT,
  );
  rootSpan.addEvent(
    'order.validated',
    {
      'order.ok': true,
      'db.query.text': "SELECT * FROM orders WHERE email = 'CANARY_SQL_EMAIL@example.com' AND pin = 987654",
    },
    eventTime,
  );
  rootSpan.setStatus({ code: SpanStatusCode.OK });

  const childCtx = trace.setSpan(ROOT_CONTEXT, rootSpan);
  const childSpan = tracer.startSpan(
    'llm.complete',
    {
      kind: SpanKind.CLIENT,
      startTime: childStart,
      attributes: {
        'gen_ai.system': 'openai',
        'gen_ai.usage.input_tokens': 120,
        'gen_ai.usage.output_tokens': 45,
        'gen_ai.prompt': 'CANARY_AI_PROMPT_TOP_SECRET',
        'gen_ai.completion': 'CANARY_AI_OUTPUT_TOP_SECRET',
        'exception.message': 'PG ERROR DETAIL: Key (secret)=(CANARY_PG_DETAIL_ROW) failed at /Users/alice/repo/db.ts with sk-CANARY_OPENAI_KEY_12345678',
        'db.redis.value': 'CANARY_REDIS_VALUE_SECRET',
        'db.redis.key': 'session:abcdef1234567890',
        'db.statement': 'SET session:abcdef1234567890 CANARY_REDIS_CMD_SECRET',
      },
    },
    childCtx,
  );
  childSpan.setStatus({
    code: SpanStatusCode.ERROR,
    message: 'Upstream error at /Users/alice/app/src/llm.ts with Bearer CANARY_STATUS_SECRET',
  });

  // End root before child so SimpleSpanProcessor exports [rootSpan, childSpan] in index order.
  rootSpan.end(rootEnd);
  childSpan.end(childEnd);

  await provider.forceFlush();
  const spans = [...exporter.getFinishedSpans()];
  await provider.shutdown();

  if (spans.length !== 2) {
    throw new Error(`Expected 2 SDK spans, got ${spans.length}`);
  }
  if (spans[0].droppedAttributesCount !== 1 || spans[1].droppedAttributesCount !== 0) {
    throw new Error(
      `Unexpected SDK droppedAttributesCount: [${spans[0].droppedAttributesCount}, ${spans[1].droppedAttributesCount}]`,
    );
  }

  const pbBytes = ProtobufTraceSerializer.serializeRequest(spans);
  const jsonBytes = JsonTraceSerializer.serializeRequest(spans);
  if (!pbBytes || !jsonBytes) {
    throw new Error('Failed to serialize trace fixtures');
  }

  const expected = {
    signal: 'traces',
    record_count: 2,
    completeness: 'unknown',
    evidence_source: 'external_otlp',
    service_name: 'checkout-api',
    scope_name: '@bdev/otel-sdk-fixture',
    scope_version: '0.303.0',
    project_id: 'proj_checkout',
    run_id: 'run_sdk_01',
    blob_digest: sha256Hex(blobBytes),
    forbidden_canaries: [
      'CANARY_URL_PASS',
      'CANARY_QUERY_SECRET',
      'CANARY_FRAG',
      'CANARY_AUTH_TOKEN_999',
      'CANARY_COOKIE_SECRET',
      'CANARY_SQL_EMAIL',
      '987654',
      'CANARY_STATUS_SECRET',
      'CANARY_AI_PROMPT_TOP_SECRET',
      'CANARY_AI_OUTPUT_TOP_SECRET',
      'CANARY_PG_DETAIL_ROW',
      'CANARY_OPENAI_KEY_12345678',
      'CANARY_REDIS_VALUE_SECRET',
      'CANARY_REDIS_CMD_SECRET',
      '/Users/alice',
    ],
    spans: [
      {
        trace_id: traceId,
        span_id: rootSpanId,
        parent_span_id: null,
        trace_flags: '01',
        name: 'POST /v1/orders',
        span_kind: 'server',
        start_unix_ns: hrToNsString(rootStart),
        end_unix_ns: hrToNsString(rootEnd),
        status_code: 'ok',
        event_count: 1,
        link_count: 1,
        dropped_attributes_count: 1,
      },
      {
        trace_id: traceId,
        span_id: childSpanId,
        parent_span_id: rootSpanId,
        trace_flags: '01',
        name: 'llm.complete',
        span_kind: 'client',
        start_unix_ns: hrToNsString(childStart),
        end_unix_ns: hrToNsString(childEnd),
        status_code: 'error',
        event_count: 0,
        link_count: 0,
        dropped_attributes_count: 0,
      },
    ],
  };

  writeFileSync(join(__dirname, 'traces.pb'), pbBytes);
  writeFileSync(join(__dirname, 'traces.json'), Buffer.from(jsonBytes));
  writeFileSync(join(__dirname, 'traces.expected.json'), JSON.stringify(expected, null, 2) + '\n');
}

async function generateLogFixtures() {
  const resource = makeResource('checkout-worker', '2.1.0');
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const spanId = '00f067aa0ba902b7';
  const t0 = [1735200001, 100000000];
  const obs0 = [1735200001, 105000000];
  const t1 = [1735200002, 200000000];
  const obs1 = [1735200002, 200500000];

  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    resource,
    processors: [new SimpleLogRecordProcessor({ exporter })],
    // Allow 3 attributes per log record so the 4th and 5th attributes on log 0
    // are dropped by the SDK itself, producing droppedAttributesCount = 2.
    logRecordLimits: { attributeCountLimit: 3 },
  });

  const logger = provider.getLogger('@bdev/otel-logs-fixture', '0.303.0', { schemaUrl: SCHEMA_URL });
  const spanCtx = trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: TraceFlags.SAMPLED,
  });

  logger.emit({
    timestamp: t0,
    observedTimestamp: obs0,
    severityNumber: SeverityNumber.WARN,
    severityText: 'WARN',
    body: 'User login failed Authorization: Bearer CANARY_LOG_BODY_SECRET',
    attributes: {
      component: 'auth',
      api_key: 'CANARY_LOG_API_KEY',
      'url.full': 'https://user:CANARY_LOG_URL_PASS@auth.local/login?code=CANARY_OAUTH_CODE',
      'dropped.extra_1': 'dropped-by-sdk-attribute-limit-1',
      'dropped.extra_2': 'dropped-by-sdk-attribute-limit-2',
    },
    context: spanCtx,
  });

  logger.emit({
    timestamp: t1,
    observedTimestamp: obs1,
    severityNumber: SeverityNumber.INFO,
    severityText: 'INFO',
    body: 'CANARY_LOG_BODY_DUPLICATE',
    attributes: {
      'worker.queue': 'emails',
      attempt: 1,
    },
  });

  logger.emit({
    timestamp: t1,
    observedTimestamp: obs1,
    severityNumber: SeverityNumber.INFO,
    severityText: 'INFO',
    body: 'CANARY_LOG_BODY_DUPLICATE',
    attributes: {
      'worker.queue': 'emails',
      attempt: 1,
    },
  });

  await provider.forceFlush();
  const logs = [...exporter.getFinishedLogRecords()];
  await provider.shutdown();

  if (logs.length !== 3) {
    throw new Error(`Expected 3 SDK log records, got ${logs.length}`);
  }
  if (logs[0].droppedAttributesCount !== 2 || logs[1].droppedAttributesCount !== 0 || logs[2].droppedAttributesCount !== 0) {
    throw new Error(
      `Unexpected SDK log droppedAttributesCount: [${logs.map((l) => l.droppedAttributesCount).join(', ')}]`,
    );
  }

  const pbBytes = ProtobufLogsSerializer.serializeRequest(logs);
  const jsonBytes = JsonLogsSerializer.serializeRequest(logs);
  if (!pbBytes || !jsonBytes) {
    throw new Error('Failed to serialize log fixtures');
  }

  const expected = {
    signal: 'logs',
    record_count: 3,
    completeness: 'unknown',
    evidence_source: 'external_otlp',
    service_name: 'checkout-worker',
    scope_name: '@bdev/otel-logs-fixture',
    scope_version: '0.303.0',
    project_id: 'proj_checkout',
    run_id: 'run_sdk_01',
    forbidden_canaries: [
      'CANARY_LOG_BODY_SECRET',
      'CANARY_LOG_API_KEY',
      'CANARY_LOG_URL_PASS',
      'CANARY_OAUTH_CODE',
      'CANARY_LOG_BODY_DUPLICATE',
    ],
    logs: [
      {
        time_unix_ns: hrToNsString(t0),
        observed_unix_ns: hrToNsString(obs0),
        severity_number: 13,
        severity_text: 'WARN',
        trace_id: traceId,
        span_id: spanId,
        trace_flags: '01',
        body_omitted: true,
        dropped_attributes_count: 2,
      },
      {
        time_unix_ns: hrToNsString(t1),
        observed_unix_ns: hrToNsString(obs1),
        severity_number: 9,
        severity_text: 'INFO',
        trace_id: null,
        span_id: null,
        trace_flags: null,
        body_omitted: true,
        dropped_attributes_count: 0,
      },
      {
        time_unix_ns: hrToNsString(t1),
        observed_unix_ns: hrToNsString(obs1),
        severity_number: 9,
        severity_text: 'INFO',
        trace_id: null,
        span_id: null,
        trace_flags: null,
        body_omitted: true,
        dropped_attributes_count: 0,
      },
    ],
  };

  writeFileSync(join(__dirname, 'logs.pb'), pbBytes);
  writeFileSync(join(__dirname, 'logs.json'), Buffer.from(jsonBytes));
  writeFileSync(join(__dirname, 'logs.expected.json'), JSON.stringify(expected, null, 2) + '\n');
}

async function generateMetricFixtures() {
  const resource = makeResource('checkout-billing', '2.1.0');

  const tStart = [1735200000, 0];
  const t1 = [1735200010, 0];
  const t2 = [1735200020, 0];

  const gaugeAttrs = {
    'http.route': '/v1/orders',
    'http.request.header.authorization': 'Bearer CANARY_METRIC_AUTH',
  };
  const queryAttrs = {
    'db.system': 'postgresql',
    'db.query.text': "SELECT count(*) FROM users WHERE ssn = 'CANARY_METRIC_SQL_SSN'",
  };

  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 600_000,
  });

  // Pin Date.now deterministically during MeterProvider recording and collection
  // so generated .pb and .json fixtures are byte-for-byte reproducible across runs.
  const realDateNow = Date.now;
  let fakeNowMs = tStart[0] * 1_000;
  Date.now = () => fakeNowMs;

  let batches;
  try {
    const provider = new MeterProvider({
      resource,
      readers: [reader],
    });
    const meter = provider.getMeter('@bdev/otel-metrics-fixture', '0.303.0', { schemaUrl: SCHEMA_URL });

    const activeRequests = meter.createGauge('http.server.active_requests', {
      description: 'Active HTTP requests',
      unit: '1',
      valueType: ValueType.DOUBLE,
    });
    const dbQueries = meter.createCounter('db.client.queries', {
      description: 'Total database queries',
      unit: '{query}',
      valueType: ValueType.INT,
    });
    const requestDuration = meter.createHistogram('http.server.request.duration', {
      description: 'HTTP request latency',
      unit: 'ms',
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: [10, 50, 100] },
    });

    activeRequests.record(12.5, gaugeAttrs);
    dbQueries.add(42, queryAttrs);

    fakeNowMs = t1[0] * 1_000;
    await provider.forceFlush();

    activeRequests.record(15.5, gaugeAttrs);
    dbQueries.add(7, queryAttrs);
    for (const sampleMs of [5.0, 20.0, 30.0, 60.0, 110.5]) {
      requestDuration.record(sampleMs, { 'http.request.method': 'POST' });
    }

    fakeNowMs = t2[0] * 1_000;
    await provider.shutdown();
    batches = exporter.getMetrics();
  } finally {
    Date.now = realDateNow;
  }

  if (batches.length !== 2) {
    throw new Error(`Expected 2 SDK metric collection batches, got ${batches.length}`);
  }

  const resourceMetrics = {
    resource: batches[0].resource,
    scopeMetrics: batches.flatMap((batch) => batch.scopeMetrics),
  };

  const pbBytes = ProtobufMetricsSerializer.serializeRequest(resourceMetrics);
  const jsonBytes = JsonMetricsSerializer.serializeRequest(resourceMetrics);
  if (!pbBytes || !jsonBytes) {
    throw new Error('Failed to serialize metric fixtures');
  }

  const expected = {
    signal: 'metrics',
    record_count: 5,
    completeness: 'unknown',
    evidence_source: 'external_otlp',
    service_name: 'checkout-billing',
    scope_name: '@bdev/otel-metrics-fixture',
    scope_version: '0.303.0',
    project_id: 'proj_checkout',
    run_id: 'run_sdk_01',
    forbidden_canaries: [
      'CANARY_METRIC_AUTH',
      'CANARY_METRIC_SQL_SSN',
    ],
    points: [
      {
        metric_name: 'http.server.active_requests',
        metric_kind: 'gauge',
        temporality: 'unspecified',
        is_monotonic: null,
        start_unix_ns: hrToNsString(tStart),
        time_unix_ns: hrToNsString(t1),
      },
      {
        metric_name: 'db.client.queries',
        metric_kind: 'sum',
        temporality: 'cumulative',
        is_monotonic: true,
        start_unix_ns: hrToNsString(tStart),
        time_unix_ns: hrToNsString(t1),
        int_value: 42,
      },
      {
        metric_name: 'http.server.active_requests',
        metric_kind: 'gauge',
        temporality: 'unspecified',
        is_monotonic: null,
        start_unix_ns: hrToNsString(tStart),
        time_unix_ns: hrToNsString(t2),
      },
      {
        metric_name: 'db.client.queries',
        metric_kind: 'sum',
        temporality: 'cumulative',
        is_monotonic: true,
        start_unix_ns: hrToNsString(tStart),
        time_unix_ns: hrToNsString(t2),
        int_value: 49,
      },
      {
        metric_name: 'http.server.request.duration',
        metric_kind: 'histogram',
        temporality: 'cumulative',
        is_monotonic: null,
        start_unix_ns: hrToNsString(t1),
        time_unix_ns: hrToNsString(t2),
        hist_count: 5,
      },
    ],
  };

  writeFileSync(join(__dirname, 'metrics.pb'), pbBytes);
  writeFileSync(join(__dirname, 'metrics.json'), Buffer.from(jsonBytes));
  writeFileSync(join(__dirname, 'metrics.expected.json'), JSON.stringify(expected, null, 2) + '\n');
}

await generateTraceFixtures();
await generateLogFixtures();
await generateMetricFixtures();
console.log('Generated OpenTelemetry SDK provider fixtures for traces, logs, and metrics.');
