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
  DEFAULT_CONTEXT_KIND,
  isEvaluableContext,
  isMultiContext,
  type ContextAttributes,
  type ContextScalar,
} from './context.js';
import { LIMITS } from './limits.js';

/** The attribute a kind lists its private attributes in. */
export const PRIVATE_ATTRIBUTES = 'privateAttributes';

/** How much a catalog holds and what one report may carry; the server checks the same. */
export const CATALOG_LIMITS = {
  /** Kinds in one catalog. A context holds at most 10; an app may see more across contexts. */
  kinds: 20,
  /** Attributes of one kind, as many as one context of that kind may have. */
  attributesPerKind: LIMITS.contextAttributes,
  /** Distinct sample values kept for one attribute. */
  samplesPerAttribute: 5,
  /** Longest string kept as a sample; longer values are never sampled, not cut. */
  sampleLength: 64,
  /** Attributes in one report. */
  attributesPerReport: 250,
  /**
   * UTF-8 bytes of one report's JSON, half the server's 256 KiB body limit:
   * 250 attributes with samples full of escapes or 4-byte characters would
   * pass the limit, so a report stops short of this.
   */
  reportBytes: 128 * 1024,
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
  if (options.allAttributesPrivate === true) return true;
  if (options.privateAttributes?.includes(name) === true) return true;
  const own = Object.hasOwn(attributes, PRIVATE_ATTRIBUTES) ? attributes[PRIVATE_ATTRIBUTES] : null;
  return Array.isArray(own) && own.includes(name);
}

const TYPE_BIT: Record<AttributeType, number> = { string: 1, number: 2, boolean: 4, list: 8 };

function typesOf(bits: number): AttributeType[] {
  return ATTRIBUTE_TYPES.filter((t) => (bits & TYPE_BIT[t]) !== 0);
}

function typeOf(value: unknown): AttributeType | undefined {
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : undefined;
  if (typeof value === 'boolean') return 'boolean';
  return undefined;
}

/** Bytes `text` takes in UTF-8, without encoding it. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    // A surrogate pair is one 4-byte character; a lone surrogate becomes U+FFFD, 3 bytes.
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** A value worth showing as a sample: a short string, a finite number or a boolean. */
function sampleable(value: unknown): value is ContextScalar {
  if (typeof value === 'string') {
    return value.length > 0 && value.length <= CATALOG_LIMITS.sampleLength;
  }
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

interface Entry {
  types: number;
  sentTypes: number;
  /** Distinct samples, oldest first, keyed by type and value. */
  samples: Map<string, ContextScalar>;
  /** How many of `samples`, from the start, the server has. */
  sentSamples: number;
  private: boolean;
  sentPrivate: boolean;
}

/** What one report took from an entry, marked as sent once the server has it. */
interface Mark {
  entry: Entry;
  types: number;
  samples: number;
  private: boolean;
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
    if (!isEvaluableContext(context)) return;
    this.observed++;
    if (!isMultiContext(context)) {
      this.observeKind(DEFAULT_CONTEXT_KIND, context);
      return;
    }
    for (const kind of Object.keys(context)) {
      if (kind === 'kind') continue;
      this.observeKind(kind, context[kind] as ContextAttributes);
    }
  }

  private observeKind(kind: string, attributes: ContextAttributes): void {
    let entries = this.kinds.get(kind);
    if (entries === undefined) {
      if (this.kinds.size >= CATALOG_LIMITS.kinds) {
        this.dropped++;
        return;
      }
      entries = new Map();
      this.kinds.set(kind, entries);
    }
    for (const name of Object.keys(attributes)) {
      if (name === PRIVATE_ATTRIBUTES || name.length > LIMITS.attributeNameLength) continue;
      const value = attributes[name];
      const type = typeOf(value);
      if (type === undefined) continue;
      let entry = entries.get(name);
      if (entry === undefined) {
        if (entries.size >= CATALOG_LIMITS.attributesPerKind) {
          this.dropped++;
          continue;
        }
        entry = {
          types: 0,
          sentTypes: 0,
          samples: new Map(),
          sentSamples: 0,
          private: false,
          sentPrivate: false,
        };
        entries.set(name, entry);
      }
      entry.types |= TYPE_BIT[type];
      if (entry.private) continue;
      if (isPrivateAttribute(attributes, name, this.privacy)) {
        entry.private = true;
        entry.samples.clear();
        entry.sentSamples = 0;
        continue;
      }
      // A key identifies one person or thing; a catalog has no use for a few of them.
      if (name === 'key') continue;
      if (type === 'list') {
        for (const item of value as ContextScalar[]) this.sample(entry, item);
      } else {
        this.sample(entry, value);
      }
    }
  }

  private sample(entry: Entry, value: unknown): void {
    if (entry.samples.size >= CATALOG_LIMITS.samplesPerAttribute || !sampleable(value)) return;
    const id = `${typeof value}:${String(value)}`;
    if (!entry.samples.has(id)) entry.samples.set(id, value);
  }

  /**
   * What the server has not been told, at most attributesPerReport
   * attributes, or undefined when there is nothing new. Call `sent()` on the
   * answer once the server took it; otherwise the same is offered again.
   * Starts a new round of `maxContexts` observations either way.
   */
  report(): PendingReport | undefined {
    this.observed = 0;
    const marks: Mark[] = [];
    const kinds: CatalogKind[] = [];
    // `{"kinds":[]}`, then each kind's `{"kind":"…","attributes":[]},`.
    let bytes = 12;
    fill: for (const [kind, entries] of this.kinds) {
      // Added to the report with its first attribute, so leaving the loop early loses nothing.
      const attributes: CatalogAttribute[] = [];
      const header = 30 + kind.length;
      for (const [name, entry] of entries) {
        if (marks.length >= CATALOG_LIMITS.attributesPerReport) break fill;
        const fresh = entry.private ? !entry.sentPrivate : entry.samples.size > entry.sentSamples;
        if (!fresh && entry.types === entry.sentTypes) continue;
        const a: CatalogAttribute = { name, types: typesOf(entry.types) };
        if (entry.private) a.private = true;
        else if (entry.samples.size > entry.sentSamples) {
          a.samples = [...entry.samples.values()].slice(entry.sentSamples);
        }
        const size = utf8Length(JSON.stringify(a)) + 1 + (attributes.length === 0 ? header : 0);
        if (marks.length > 0 && bytes + size > CATALOG_LIMITS.reportBytes) break fill;
        bytes += size;
        if (attributes.length === 0) kinds.push({ kind, attributes });
        attributes.push(a);
        marks.push({
          entry,
          types: entry.types,
          samples: entry.samples.size,
          private: entry.private,
        });
      }
    }
    if (kinds.length === 0) return undefined;
    return {
      report: { kinds },
      sent: () => {
        for (const m of marks) {
          m.entry.sentTypes |= m.types;
          if (m.private) m.entry.sentPrivate = true;
          // Samples taken back since (the attribute turned private) are not counted.
          else if (!m.entry.private) {
            m.entry.sentSamples = Math.max(m.entry.sentSamples, m.samples);
          }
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
        entry.sentTypes = 0;
        entry.sentSamples = 0;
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
