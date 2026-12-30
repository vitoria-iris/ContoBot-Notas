import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { redactSpan } from './redacting-span-exporter';

const API = join(__dirname, '../../..');
const TOKEN = `A${randomBytes(32).toString('base64url').slice(1)}`;
const PACKAGE = `${Buffer.from('{"t":"ficticio"}').toString('base64url')}.${randomBytes(32).toString('base64url')}`;
const SIGNATURE = randomBytes(32).toString('hex');
const STORAGE = `https://arquivos.example.com/n.pdf?X-Amz-Date=20261230T000000Z&X-Amz-Signature=${SIGNATURE}`;
const SECRETS = [TOKEN, PACKAGE, SIGNATURE];

const leaked = (text: string) =>
  SECRETS.filter(
    (secret) =>
      text.includes(secret) || text.includes(encodeURIComponent(secret)),
  );

const span = (over: Partial<ReadableSpan> = {}): ReadableSpan =>
  ({
    name: 'GET',
    kind: SpanKind.SERVER,
    spanContext: () => ({ traceId: 't', spanId: 's', traceFlags: 1 }),
    startTime: [1, 0],
    endTime: [2, 0],
    status: { code: SpanStatusCode.UNSET },
    attributes: {},
    links: [],
    events: [],
    duration: [1, 0],
    ended: true,
    resource: {},
    instrumentationScope: { name: 'http' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    ...over,
  }) as ReadableSpan;

describe('download links in the traces', () => {
  it.each([
    ['url.path', `/d/${TOKEN}/pdf`, '/d/[REDACTED]/pdf'],
    ['http.target', `/d/${TOKEN}/xml?a=1`, '/d/[REDACTED]/xml?a=1'],
    [
      'url.path',
      `/v1/invoice-package-links/${PACKAGE}`,
      '/v1/invoice-package-links/[REDACTED]',
    ],
    [
      'url.full',
      `https://api.example.com/d/${TOKEN}`,
      'https://api.example.com/d/[REDACTED]',
    ],
    ['http.url', STORAGE, STORAGE.replace(SIGNATURE, '[REDACTED]')],
    [
      'url.query',
      `page=2&X-Amz-Signature=${SIGNATURE}`,
      'page=2&X-Amz-Signature=[REDACTED]',
    ],
    ['url.query', 'token=abc&page=2', 'token=[REDACTED]&page=2'],
    ['url.query', '?token=abc', 'token=[REDACTED]'],
    [
      'url.query',
      `u=${encodeURIComponent(`https://api.example.com/d/${TOKEN}`)}`,
      'u=https%3A%2F%2Fapi.example.com%2Fd%2F[REDACTED]',
    ],
    [
      'exemplo',
      `veja https://api.example.com/d/${TOKEN}`,
      'veja https://api.example.com/d/[REDACTED]',
    ],
    ['http.route', '/d/:token/pdf', '/d/:token/pdf'],
    ['url.path', '/v1/invoices/123', '/v1/invoices/123'],
  ])('%s: %s', (key, value, expected) => {
    expect(
      redactSpan(span({ attributes: { [key]: value } })).attributes,
    ).toEqual({ [key]: expected });
  });

  it('covers name, status, events, links and lists, and keeps the rest of the span', () => {
    const link = `https://api.example.com/d/${TOKEN}`;
    const original = span({
      name: `GET ${link}`,
      status: { code: SpanStatusCode.ERROR, message: `falha em ${link}` },
      attributes: { lista: [link, STORAGE], 'http.status_code': 500 },
      events: [
        {
          name: 'exception',
          time: [1, 0],
          attributes: {
            'exception.message': `GET ${STORAGE}`,
            'exception.stacktrace': `Error: /v1/invoice-package-links/${PACKAGE}\n    at x`,
          },
        },
      ],
      links: [
        {
          context: { traceId: 'a', spanId: 'b', traceFlags: 1 },
          attributes: { origem: link },
        },
      ],
    });
    const sent = redactSpan(original);
    expect(leaked(JSON.stringify(sent))).toEqual([]);
    expect(sent.attributes['http.status_code']).toBe(500);
    expect(sent.status.code).toBe(SpanStatusCode.ERROR);
    expect(sent.spanContext()).toEqual(original.spanContext());
    expect(Object.keys(sent)).toEqual(
      expect.arrayContaining(Object.keys(original)),
    );
    // The span still in the process is not changed.
    expect(original.name).toContain(TOKEN);
  });

  it('covers lists and objects at any depth, and keeps the other values', () => {
    const bytes = new Uint8Array([1, 2]);
    const { attributes } = redactSpan(
      span({
        attributes: {
          nested: { list: [[`/d/${TOKEN}/pdf`], 7], none: null },
          bytes,
        },
      }),
    );
    expect(attributes).toEqual({
      nested: { list: [['/d/[REDACTED]/pdf'], 7], none: null },
      bytes,
    });
    expect(attributes.bytes).toBe(bytes);
  });

  it('with the tracing on, nothing sent to the collector opens a file', async () => {
    let sent = '';
    const collector = createServer((req, res) => {
      req.on('data', (chunk: Buffer) => (sent += chunk.toString('latin1')));
      req.on('end', () => res.end('{}'));
    });
    await new Promise<void>((done) => collector.listen(0, '127.0.0.1', done));
    const { port } = collector.address() as AddressInfo;
    const child = spawn(
      process.execPath,
      [
        '-r',
        'ts-node/register/transpile-only',
        '-r',
        'tsconfig-paths/register',
        '-e',
        `
require('./src/infra/observability/tracing');
const http = require('node:http');
const { trace } = require('@opentelemetry/api');
const { redactDownloadLinks } = require('./src/infra/logging/redact-urls');
const logger = require('pino')({ hooks: { streamWrite: redactDownloadLinks } }, { write() {} });
const app = require('express')();
app.get('/d/:token/pdf', (_q, r) => r.redirect(302, '${STORAGE}'));
app.get('/v1/invoice-package-links/:token', (q, r) => {
  logger.error({ link: q.url }, 'pacote ' + q.url);
  const span = trace.getActiveSpan();
  span.recordException(new Error('falha em ' + q.url));
  span.setStatus({ code: 2, message: q.url });
  r.send('ok');
});
const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  const get = (path) => new Promise((ok) => http.get({ host: '127.0.0.1', port, path }, (r) => { r.resume(); r.on('end', ok); }));
  await get('/d/${TOKEN}/pdf');
  await get('/v1/invoice-package-links/${PACKAGE}');
  await get('/n.pdf?X-Amz-Signature=${SIGNATURE}');
  await fetch('http://127.0.0.1:' + port + '/d/${TOKEN}/pdf', { redirect: 'manual' });
  await fetch('http://127.0.0.1:1/d/${TOKEN}/pdf').catch(() => undefined);
  server.close();
  process.emit('SIGTERM');
});`,
      ],
      {
        cwd: API,
        env: {
          PATH: process.env.PATH,
          OTEL_ENABLED: 'true',
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
          OTEL_NODE_RESOURCE_DETECTORS: 'none',
        },
        timeout: 90_000,
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const code = await new Promise((done) => child.on('close', done));
    collector.closeAllConnections();
    await new Promise((done) => collector.close(done));
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(leaked(sent)).toEqual([]);
    // What makes the traces useful is still there: the route, the calls out, the error and the log.
    for (const kept of [
      '/d/:token/pdf',
      '/d/[REDACTED]/pdf',
      'url.full',
      'falha em /v1/invoice-package-links/[REDACTED]',
      'pacote /v1/invoice-package-links/[REDACTED]',
    ])
      expect(sent).toContain(kept);
  }, 100_000);
});
