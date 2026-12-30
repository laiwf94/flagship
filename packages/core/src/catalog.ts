// The context catalog: which kinds of context an app evaluates, which
// attributes each kind has, their types and a few sample values, so the rule
// builder can offer them. SDKs collect it as they evaluate and send what is
// new to `POST /sdk/v1/contexts`. No dependency on zod, so the edge SDK can
// carry it.
//
// Private attributes never leave an app with their values. A kind lists its
// own in `privateAttributes`, and an SDK can name more for every kind or make
// them all private:
//
//   { "key": "u-42", "email": "a@example.com", "privateAttributes": ["email"] }
//
// For a private attribute the catalog holds its name and type, never a value.
// Once any context marks an attribute private, the catalog forgets the samples
// it held for it and takes no more, so marking it on some contexts is enough.

import {
  contextKinds,
  contextOfKind,
  isEvaluableContext,
  type ContextAttributes,
  type ContextScalar,
} from './context.js';
import { LIMITS, own } from './limits.js';

// The one platform API the catalog uses, there in every runtime the SDKs run
// on (Node, browsers, workerd, Deno); core is built without DOM or Node types.
declare const TextEncoder: new () => { encode(input: string): Uint8Array };

/** The attribute a kind lists its private attributes in. */
export const PRIVATE_ATTRIBUTES = 'privateAttributes';

// The bounds as plain numbers, so a bundler inlines them and an SDK that never
// reads CATALOG_LIMITS doesn't carry the object.
const KINDS = 20;
const SAMPLES = 5;
const SAMPLE_LENGTH = 64;
const REPORT_ATTRIBUTES = 250;
const REPORT_BYTES = 128 * 1024;

/** How much a catalog holds and what one report may carry; the server checks the same. */
export const CATALOG_LIMITS = {
  /** Kinds in one catalog. A context holds at most 10; an app may see more across contexts. */
  kinds: KINDS,
  /** Attributes of one kind, as many as one context of that kind may have. */
  attributesPerKind: LIMITS.contextAttributes,
  /** Distinct sample values kept for one attribute. */
  samplesPerAttribute: SAMPLES,
  /** Longest string kept as a sample; longer values are never sampled, not cut. */
  sampleLength: SAMPLE_LENGTH,
  /** Attributes in one report. */
  attributesPerReport: REPORT_ATTRIBUTES,
  /**
   * UTF-8 bytes of one report's JSON, half the server's 256 KiB body limit:
   * 250 attributes with samples full of escapes or 4-byte characters would
   * pass the limit, so a report stops short of this.
   */
  reportBytes: REPORT_BYTES,
} as const;

/** The types an attribute's values had: a list attribute is `list`, whatever it holds. */
export const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'list'] as const;
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number];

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

/** What an SDK makes private beyond what each context lists. */
export interface PrivacyOptions {
  /** Attribute names private in every kind. `key` can't be: it identifies the context. */
  privateAttributes?: readonly string[];
  /** Every attribute but `key` is private: the catalog gets names and types only. */
  allAttributesPrivate?: boolean;
}

/**
 * Whether `name` is private for a kind with these attributes: listed in the
 * kind's own `privateAttributes`, in the SDK-wide list, or everything is.
 * `key` never is, since events identify a context by it.
 */
export function isPrivateAttribute(
  attributes: ContextAttributes,
  name: string,
  options: PrivacyOptions = {},
): boolean {
  if (name === 'key') return false;
  const listed = own(attributes, PRIVATE_ATTRIBUTES);
  return (
    options.allAttributesPrivate === true ||
    options.privateAttributes?.includes(name) === true ||
    (Array.isArray(listed) && listed.includes(name))
  );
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
    if (this.observed >= this.maxContexts || !isEvaluableContext(context)) return;
    this.observed++;
    for (const kind of contextKinds(context)) {
      this.observeKind(kind, contextOfKind(context, kind) as ContextAttributes);
    }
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
      if (name === PRIVATE_ATTRIBUTES || name.length > LIMITS.attributeNameLength || !type) {
        continue;
      }
      let entry = entries.get(name);
      if (entry === undefined) {
        if (entries.size >= LIMITS.contextAttributes) {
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
