// The context catalog, as ContextCatalog in @flagship/core collects it,
// repeated here so the browser SDK stays free of dependencies; catalog.test.ts
// checks that the two make the same reports. The browser reports which kinds
// and attributes its contexts have, their types and a few sample values, so
// the rule builder can offer them. Private attributes go by name and type,
// never with a value: a kind lists its own in `privateAttributes`, and the
// client can name more for every kind or make them all private.

import type { ContextAttributes } from './client.js';

type ContextScalar = string | number | boolean;

/** The attribute a kind lists its private attributes in. */
const PRIVATE_ATTRIBUTES = 'privateAttributes';

// The bounds of CATALOG_LIMITS and LIMITS in @flagship/core.
const KINDS = 20;
const ATTRIBUTES_PER_KIND = 100;
const ATTRIBUTE_NAME_LENGTH = 64;
const CONTEXT_KINDS = 10;
const SAMPLES = 5;
const SAMPLE_LENGTH = 64;
const REPORT_ATTRIBUTES = 250;
const REPORT_BYTES = 128 * 1024;

const KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasKey(v: unknown): v is ContextAttributes {
  return isRecord(v) && typeof v['key'] === 'string' && v['key'].length > 0;
}

/**
 * The kinds of a context evaluation can read, with their attributes, or
 * undefined for one it can't: isEvaluableContext, contextKinds and
 * contextOfKind in @flagship/core.
 */
function kindsOf(context: unknown): [string, ContextAttributes][] | undefined {
  if (!isRecord(context) || context['kind'] !== 'multi' || Object.hasOwn(context, 'key')) {
    return hasKey(context) ? [['user', context]] : undefined;
  }
  const out: [string, ContextAttributes][] = [];
  for (const kind of Object.keys(context)) {
    if (kind === 'kind') continue;
    const attributes = context[kind];
    if (!KIND_PATTERN.test(kind) || kind === 'key' || kind === 'multi' || !hasKey(attributes)) {
      return undefined;
    }
    out.push([kind, attributes]);
  }
  return out.length >= 1 && out.length <= CONTEXT_KINDS ? out : undefined;
}

/** What the client makes private beyond what each context lists. */
export interface PrivacyOptions {
  privateAttributes?: readonly string[];
  allAttributesPrivate?: boolean;
}

function isPrivateAttribute(
  attributes: ContextAttributes,
  name: string,
  options: PrivacyOptions,
): boolean {
  if (name === 'key') return false;
  const listed = Object.hasOwn(attributes, PRIVATE_ATTRIBUTES)
    ? attributes[PRIVATE_ATTRIBUTES]
    : undefined;
  return (
    options.allAttributesPrivate === true ||
    options.privateAttributes?.includes(name) === true ||
    (Array.isArray(listed) && (listed as unknown[]).includes(name))
  );
}

/** The types an attribute's values had: a list attribute is `list`, whatever it holds. */
const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'list'] as const;
type AttributeType = (typeof ATTRIBUTE_TYPES)[number];

/** What a report says about one attribute of one kind. */
export interface CatalogAttribute {
  name: string;
  /** Every type seen for it, in ATTRIBUTE_TYPES order. */
  types: AttributeType[];
  /** Values not reported before; never for `key` or a private attribute. */
  samples?: ContextScalar[] | undefined;
  /** Some context marked it private: its values are never sent. */
  private?: true | undefined;
}

export interface CatalogKind {
  kind: string;
  attributes: CatalogAttribute[];
}

/** The body of `POST /sdk/v1/contexts`. */
export interface CatalogReport {
  kinds: CatalogKind[];
}

function typeOf(value: unknown): AttributeType | undefined {
  if (Array.isArray(value)) return 'list';
  const t = typeof value;
  return t === 'string' || t === 'boolean' || (t === 'number' && Number.isFinite(value))
    ? t
    : undefined;
}

/** A value worth showing as a sample: a short string, a finite number or a boolean. */
function sampleable(value: unknown): value is ContextScalar {
  const t = typeOf(value);
  return t === 'string'
    ? (value as string).length > 0 && (value as string).length <= SAMPLE_LENGTH
    : t !== undefined && t !== 'list';
}

interface Entry {
  types: number;
  sentTypes: number;
  /**
   * Distinct samples, oldest first. Strict equality tells types apart
   * (`"1"` is not `1`), and NaN is never sampled, so `includes` is enough.
   */
  samples: ContextScalar[];
  /** How many of `samples`, from the start, the server has. */
  sentSamples: number;
  private: boolean;
  sentPrivate: boolean;
}

/** A report waiting for the server's answer. */
export interface PendingReport {
  report: CatalogReport;
  /** Marks what it carries as sent, so the next report holds only what is newer. */
  sent(): void;
}

/**
 * The kinds and attributes an SDK has evaluated, bounded in size, with what
 * the server has not been told yet. `observe` is called on evaluations but
 * reads at most `maxContexts` contexts between two reports, so it costs
 * nothing measurable on a busy path; what it misses one round it sees in the
 * next.
 */
export class ContextCatalog {
  private readonly kinds = new Map<string, Map<string, Entry>>();
  private observed = 0;
  private readonly maxContexts: number;
  private readonly privacy: PrivacyOptions;
  /** Attributes the bounds kept out, for an SDK to report. */
  dropped = 0;

  constructor(options: PrivacyOptions & { maxContexts?: number } = {}) {
    this.maxContexts = options.maxContexts ?? 100;
    this.privacy = {
      allAttributesPrivate: options.allAttributesPrivate === true,
      privateAttributes: [...(options.privateAttributes ?? [])],
    };
  }

  /** Reads the kinds and attributes of a context evaluation would take; ignores anything else. */
  observe(context: unknown): void {
    if (this.observed >= this.maxContexts) return;
    const kinds = kindsOf(context);
    if (kinds === undefined) return;
    this.observed++;
    for (const [kind, attributes] of kinds) this.observeKind(kind, attributes);
  }

  private observeKind(kind: string, attributes: ContextAttributes): void {
    let entries = this.kinds.get(kind);
    if (entries === undefined) {
      if (this.kinds.size >= KINDS) {
        this.dropped++;
        return;
      }
      entries = new Map<string, Entry>();
      this.kinds.set(kind, entries);
    }
    for (const name of Object.keys(attributes)) {
      const value = attributes[name];
      const type = typeOf(value);
      if (name === PRIVATE_ATTRIBUTES || name.length > ATTRIBUTE_NAME_LENGTH || !type) {
        continue;
      }
      let entry = entries.get(name);
      if (entry === undefined) {
        if (entries.size >= ATTRIBUTES_PER_KIND) {
          this.dropped++;
          continue;
        }
        entry = {
          types: 0,
          sentTypes: 0,
          samples: [],
          sentSamples: 0,
          private: false,
          sentPrivate: false,
        };
        entries.set(name, entry);
      }
      // One bit per type, in ATTRIBUTE_TYPES order.
      entry.types |= 1 << ATTRIBUTE_TYPES.indexOf(type);
      if (entry.private) continue;
      if (isPrivateAttribute(attributes, name, this.privacy)) {
        entry.private = true;
        entry.samples = [];
        entry.sentSamples = 0;
        continue;
      }
      // A key identifies one person or thing; a catalog has no use for a few of them.
      if (name === 'key') continue;
      for (const item of type === 'list' ? (value as ContextScalar[]) : [value]) {
        if (entry.samples.length < SAMPLES && sampleable(item) && !entry.samples.includes(item)) {
          entry.samples.push(item);
        }
      }
    }
  }

  /**
   * What the server has not been told, at most attributesPerReport
   * attributes, or undefined when there is nothing new. Call `sent()` on the
   * answer once the server took it; otherwise the same is offered again.
   * Starts a new round of `maxContexts` observations either way.
   */
  report(): PendingReport | undefined {
    this.observed = 0;
    /** What the report took from each entry: its types, samples and private flag then. */
    const marks: [Entry, number, number, boolean][] = [];
    const kinds: CatalogKind[] = [];
    // `{"kinds":[]}`, then each kind's `{"kind":"…","attributes":[]},`.
    let bytes = 12;
    const encoder = new TextEncoder();
    fill: for (const [kind, entries] of this.kinds) {
      // Added to the report with its first attribute, so leaving the loop early loses nothing.
      const attributes: CatalogAttribute[] = [];
      for (const [name, entry] of entries) {
        if (marks.length >= REPORT_ATTRIBUTES) break fill;
        const fresh = entry.private ? !entry.sentPrivate : entry.samples.length > entry.sentSamples;
        if (!fresh && entry.types === entry.sentTypes) continue;
        const a: CatalogAttribute = {
          name,
          types: ATTRIBUTE_TYPES.filter((_, i) => (entry.types >> i) & 1),
        };
        if (entry.private) a.private = true;
        else if (fresh) a.samples = entry.samples.slice(entry.sentSamples);
        // In UTF-8, escapes included; a lone surrogate becomes U+FFFD, 3 bytes, as it does here.
        const size =
          encoder.encode(JSON.stringify(a)).length +
          1 +
          (attributes.length === 0 ? 30 + encoder.encode(kind).length : 0);
        if (marks.length > 0 && bytes + size > REPORT_BYTES) break fill;
        bytes += size;
        if (attributes.length === 0) kinds.push({ kind, attributes });
        attributes.push(a);
        marks.push([entry, entry.types, entry.samples.length, entry.private]);
      }
    }
    if (kinds.length === 0) return undefined;
    return {
      report: { kinds },
      sent: () => {
        for (const [entry, types, samples, wasPrivate] of marks) {
          entry.sentTypes |= types;
          if (wasPrivate) entry.sentPrivate = true;
          // Samples taken back since (the attribute turned private) are not counted.
          else if (!entry.private) entry.sentSamples = Math.max(entry.sentSamples, samples);
        }
      },
    };
  }

  /**
   * Offers everything again with the next report, so the server keeps
   * seeing the attributes still in use: an SDK calls this once a day, and the
   * server forgets attributes nobody has reported for 30 days.
   */
  resend(): void {
    for (const entries of this.kinds.values()) {
      for (const entry of entries.values()) {
        entry.sentTypes = entry.sentSamples = 0;
        entry.sentPrivate = false;
      }
    }
  }

  /** Attributes held, across kinds. */
  get size(): number {
    let n = 0;
    for (const entries of this.kinds.values()) n += entries.size;
    return n;
  }
}
