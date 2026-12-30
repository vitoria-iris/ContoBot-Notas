import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import {
  redactDownloadLinks,
  sanitizeRequestUrl,
} from '../logging/redact-urls';

/** Attributes that are an address, or its path: `url.full`, `url.path`, `http.url`, `http.target`. */
const ADDRESS_ATTRIBUTE = /^(?:url\.(?:full|path)|http\.(?:url|target))$/;
/** The query on its own, without the `?` the rule of an address looks for. */
const QUERY_ATTRIBUTE = 'url.query';

function redactText(key: string, text: string): string {
  if (ADDRESS_ATTRIBUTE.test(key)) return sanitizeRequestUrl(text) as string;
  if (key === QUERY_ATTRIBUTE)
    return (sanitizeRequestUrl(`?${text.replace(/^\?/, '')}`) as string).slice(
      1,
    );
  return redactDownloadLinks(text);
}

/** A value may also be a list or an object, at any depth. */
function redactValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') return redactText(key, value);
  if (Array.isArray(value)) return value.map((item) => redactValue(key, item));
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        redactValue(name, item),
      ]),
    );
  return value;
}

function redactAttributes<T extends Attributes | undefined>(attributes: T): T {
  if (!attributes) return attributes;
  return Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [
      key,
      redactValue(key, value),
    ]),
  ) as T;
}

/** A copy of the span as it may leave: every text of it goes through the same rule as the log. */
export function redactSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: redactDownloadLinks(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status.message
      ? { ...span.status, message: redactDownloadLinks(span.status.message) }
      : span.status,
    attributes: redactAttributes(span.attributes),
    links: span.links.map((link) => ({
      ...link,
      attributes: redactAttributes(link.attributes),
    })),
    events: span.events.map((event) => ({
      ...event,
      name: redactDownloadLinks(event.name),
      attributes: redactAttributes(event.attributes),
    })),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/** Last step before a span leaves the process, whichever instrumentation wrote it. */
export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(...[spans, done]: Parameters<SpanExporter['export']>): void {
    this.inner.export(spans.map(redactSpan), done);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
