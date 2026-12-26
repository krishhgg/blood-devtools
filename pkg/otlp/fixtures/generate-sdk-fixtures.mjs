#!/usr/bin/env node
/**
 * Generates deterministic OpenTelemetry OTLP Protobuf (.pb), OTLP JSON (.json),
 * and independent expected-output (.expected.json) fixtures for all three signals
 * (traces, logs, metrics) using pinned @opentelemetry/* SDK and transformer packages.
 *
 * Usage:
 *   cd pkg/otlp/fixtures/generator && npm ci --ignore-scripts
 *   node pkg/otlp/fixtures/generate-sdk-fixtures.mjs
 *
 * The generated binary .pb, .json, and .expected.json files are committed so
 * Blood tests run completely offline in CI with zero network access.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTraceState, SeverityNumber, SpanKind, SpanStatusCode, TraceFlags, ValueType } from './generator/node_modules/@opentelemetry/api/dist/index.mjs';
import { resourceFromAttributes } from './generator/node_modules/@opentelemetry/resources/dist/index.mjs';
import { AggregationTemporality, DataPointType } from './generator/node_modules/@opentelemetry/sdk-metrics/dist/index.mjs';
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

function generateTraceFixtures() {
  const resource = makeResource('checkout-api', '2.1.0');
  const scope = {
    name: '@bdev/otel-sdk-fixture',
    version: '0.303.0',
    schemaUrl: SCHEMA_URL,
  };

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

  const rootCtx = {
    traceId,
    spanId: rootSpanId,
    traceFlags: TraceFlags.SAMPLED,
    traceState: createTraceState('bdev=1,vendor=ok'),
    isRemote: false,
  };

  const childCtx = {
    traceId,
    spanId: childSpanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: false,
  };

  const spans = [
    {
      name: 'POST /v1/orders',
      kind: SpanKind.SERVER,
      spanContext: () => rootCtx,
      parentSpanContext: undefined,
      startTime: rootStart,
      endTime: rootEnd,
      status: { code: SpanStatusCode.OK },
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
          droppedAttributesCount: 0,
        },
      ],
      events: [
        {
          name: 'order.validated',
          time: eventTime,
          attributes: {
            'order.ok': true,
            'db.query.text': "SELECT * FROM orders WHERE email = 'CANARY_SQL_EMAIL@example.com' AND pin = 987654",
          },
          droppedAttributesCount: 0,
        },
      ],
      duration: [0, 62000000],
      ended: true,
      resource,
      instrumentationScope: scope,
      droppedAttributesCount: 1,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
    },
    {
      name: 'llm.complete',
      kind: SpanKind.CLIENT,
      spanContext: () => childCtx,
      parentSpanContext: {
        traceId,
        spanId: rootSpanId,
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      },
      startTime: childStart,
      endTime: childEnd,
      status: {
        code: SpanStatusCode.ERROR,
        message: 'Upstream error at /Users/alice/app/src/llm.ts with Bearer CANARY_STATUS_SECRET',
      },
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
      links: [],
      events: [],
      duration: [0, 35000000],
      ended: true,
      resource,
      instrumentationScope: scope,
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
    },
  ];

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

function generateLogFixtures() {
  const resource = makeResource('checkout-worker', '2.1.0');
  const scope = {
    name: '@bdev/otel-logs-fixture',
    version: '0.303.0',
    schemaUrl: SCHEMA_URL,
  };

  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const spanId = '00f067aa0ba902b7';
  const t0 = [1735200001, 100000000];
  const obs0 = [1735200001, 105000000];
  const t1 = [1735200002, 200000000];
  const obs1 = [1735200002, 200500000];

  const logs = [
    {
      hrTime: t0,
      hrTimeObserved: obs0,
      severityNumber: SeverityNumber.WARN,
      severityText: 'WARN',
      body: 'User login failed Authorization: Bearer CANARY_LOG_BODY_SECRET',
      attributes: {
        component: 'auth',
        api_key: 'CANARY_LOG_API_KEY',
        'url.full': 'https://user:CANARY_LOG_URL_PASS@auth.local/login?code=CANARY_OAUTH_CODE',
      },
      droppedAttributesCount: 2,
      spanContext: {
        traceId,
        spanId,
        traceFlags: TraceFlags.SAMPLED,
      },
      resource,
      instrumentationScope: scope,
    },
    {
      hrTime: t1,
      hrTimeObserved: obs1,
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: 'CANARY_LOG_BODY_DUPLICATE',
      attributes: {
        'worker.queue': 'emails',
        attempt: 1,
      },
      droppedAttributesCount: 0,
      spanContext: undefined,
      resource,
      instrumentationScope: scope,
    },
    {
      hrTime: t1,
      hrTimeObserved: obs1,
      severityNumber: SeverityNumber.INFO,
      severityText: 'INFO',
      body: 'CANARY_LOG_BODY_DUPLICATE',
      attributes: {
        'worker.queue': 'emails',
        attempt: 1,
      },
      droppedAttributesCount: 0,
      spanContext: undefined,
      resource,
      instrumentationScope: scope,
    },
  ];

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

function generateMetricFixtures() {
  const resource = makeResource('checkout-billing', '2.1.0');
  const scope = {
    name: '@bdev/otel-metrics-fixture',
    version: '0.303.0',
    schemaUrl: SCHEMA_URL,
  };

  const tStart = [1735200000, 0];
  const t1 = [1735200010, 0];
  const t2 = [1735200020, 0];

  const resourceMetrics = {
    resource,
    scopeMetrics: [
      {
        scope,
        metrics: [
          {
            descriptor: {
              name: 'http.server.active_requests',
              description: 'Active HTTP requests',
              unit: '1',
              valueType: ValueType.DOUBLE,
            },
            dataPointType: DataPointType.GAUGE,
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPoints: [
              {
                startTime: tStart,
                endTime: t1,
                value: 12.5,
                attributes: {
                  'http.route': '/v1/orders',
                  'http.request.header.authorization': 'Bearer CANARY_METRIC_AUTH',
                },
              },
            ],
          },
          {
            descriptor: {
              name: 'db.client.queries',
              description: 'Total database queries',
              unit: '{query}',
              valueType: ValueType.INT,
            },
            dataPointType: DataPointType.SUM,
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            isMonotonic: true,
            dataPoints: [
              {
                startTime: tStart,
                endTime: t1,
                value: 42,
                attributes: {
                  'db.system': 'postgresql',
                  'db.query.text': "SELECT count(*) FROM users WHERE ssn = 'CANARY_METRIC_SQL_SSN'",
                },
              },
              {
                startTime: tStart,
                endTime: t2,
                value: 49,
                attributes: {
                  'db.system': 'postgresql',
                  'db.query.text': "SELECT count(*) FROM users WHERE ssn = 'CANARY_METRIC_SQL_SSN'",
                },
              },
            ],
          },
          {
            descriptor: {
              name: 'http.server.request.duration',
              description: 'HTTP request latency',
              unit: 'ms',
              valueType: ValueType.DOUBLE,
            },
            dataPointType: DataPointType.HISTOGRAM,
            aggregationTemporality: AggregationTemporality.CUMULATIVE,
            dataPoints: [
              {
                startTime: tStart,
                endTime: t2,
                value: {
                  count: 5,
                  sum: 123.5,
                  buckets: {
                    boundaries: [10, 50, 100],
                    counts: [1, 2, 1, 1],
                  },
                },
                attributes: {
                  'http.request.method': 'POST',
                },
              },
            ],
          },
        ],
      },
    ],
  };

  const pbBytes = ProtobufMetricsSerializer.serializeRequest(resourceMetrics);
  const jsonBytes = JsonMetricsSerializer.serializeRequest(resourceMetrics);
  if (!pbBytes || !jsonBytes) {
    throw new Error('Failed to serialize metric fixtures');
  }

  const expected = {
    signal: 'metrics',
    record_count: 4,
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
        start_unix_ns: hrToNsString(tStart),
        time_unix_ns: hrToNsString(t2),
        hist_count: 5,
      },
    ],
  };

  writeFileSync(join(__dirname, 'metrics.pb'), pbBytes);
  writeFileSync(join(__dirname, 'metrics.json'), Buffer.from(jsonBytes));
  writeFileSync(join(__dirname, 'metrics.expected.json'), JSON.stringify(expected, null, 2) + '\n');
}

generateTraceFixtures();
generateLogFixtures();
generateMetricFixtures();
console.log('Generated real OpenTelemetry SDK fixtures for traces, logs, and metrics.');
