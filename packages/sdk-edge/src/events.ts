export interface CountEvent {
  flag: string;
  variant: string;
  count: number;
  at: number;
}

export interface FirstExposure {
  flag: string;
  variant: string;
  key: string;
  at: number;
}

export interface Conversion {
  id: string;
  event: string;
  key: string;
  value?: number;
  at: number;
}

export interface EventBatch {
  events: CountEvent[];
  exposures: FirstExposure[];
  conversions: Conversion[];
}

/** The server's limits on one events request: 1,000 items and a 256 KiB body. */
const MAX_ITEMS = 1000;
const MAX_BYTES = 200_000;

/**
 * Splits pending events into request bodies the server accepts: at most
 * 1,000 items in all, and well under its body limit even when every context
 * key is long. Empty lists are left out.
 */
export function packEvents(batch: EventBatch): Partial<EventBatch>[] {
  const out: Partial<EventBatch>[] = [];
  let current: EventBatch = { events: [], exposures: [], conversions: [] };
  let items = 0;
  let bytes = 0;
  const finish = () => {
    if (items === 0) return;
    const body: Partial<EventBatch> = {};
    if (current.events.length > 0) body.events = current.events;
    if (current.exposures.length > 0) body.exposures = current.exposures;
    if (current.conversions.length > 0) body.conversions = current.conversions;
    out.push(body);
    current = { events: [], exposures: [], conversions: [] };
    items = 0;
    bytes = 0;
  };
  const add = <K extends keyof EventBatch>(list: K, item: EventBatch[K][number]) => {
    const size = JSON.stringify(item).length + 1;
    if (items >= MAX_ITEMS || bytes + size > MAX_BYTES) finish();
    (current[list] as EventBatch[K][number][]).push(item);
    items++;
    bytes += size;
  };
  for (const e of batch.events) add('events', e);
  for (const e of batch.exposures) add('exposures', e);
  for (const c of batch.conversions) add('conversions', c);
  finish();
  return out;
}

/**
 * Events waiting to be sent: exposure counts by flag and variant, first
 * exposures by flag and context, and conversions. Every list is bounded.
 */
export class EventBuffer {
  counts = new Map<string, number>();
  first = new Map<string, FirstExposure>();
  conversions: Conversion[] = [];
  /** Start of the window the counts cover. */
  since: number;
  droppedExposures = 0;
  droppedEvents = 0;

  constructor(
    private readonly maxExposureKeys: number,
    private readonly maxEvents: number,
    now: number,
  ) {
    this.since = now;
  }

  get pending(): number {
    return this.first.size + this.conversions.length;
  }

  get empty(): boolean {
    return this.counts.size === 0 && this.pending === 0;
  }

  count(flag: string, variant: string, n = 1): void {
    const key = `${flag}\u0000${variant}`;
    const had = this.counts.get(key);
    if (had !== undefined) this.counts.set(key, had + n);
    else if (this.counts.size < this.maxExposureKeys) this.counts.set(key, n);
    else this.droppedExposures += n;
  }

  /** Keeps the earliest first exposure per flag and context. */
  firstExposure(e: FirstExposure): boolean {
    const key = `${e.flag}\u0000${e.key}`;
    const had = this.first.get(key);
    if (had !== undefined) {
      if (e.at < had.at) this.first.set(key, e);
      return true;
    }
    if (this.pending >= this.maxEvents) {
      this.droppedEvents++;
      return false;
    }
    this.first.set(key, e);
    return true;
  }

  conversion(c: Conversion): boolean {
    if (this.pending >= this.maxEvents) {
      this.droppedEvents++;
      return false;
    }
    this.conversions.push(c);
    return true;
  }

  /** Moves everything in `other` into this buffer, within its bounds. */
  merge(other: Partial<EventBatch>, since: number): void {
    for (const e of other.events ?? []) this.count(e.flag, e.variant, e.count);
    for (const e of other.exposures ?? []) this.firstExposure(e);
    for (const c of other.conversions ?? []) this.conversion(c);
    this.since = Math.min(this.since, since);
  }

  /** Empties the buffer and returns what it held. */
  take(now: number): { batch: EventBatch; since: number } {
    const since = this.since;
    const events: CountEvent[] = [...this.counts].map(([k, count]) => {
      const [flag = '', variant = ''] = k.split('\u0000');
      return { flag, variant, count, at: since };
    });
    const batch = { events, exposures: [...this.first.values()], conversions: this.conversions };
    this.counts = new Map();
    this.first = new Map();
    this.conversions = [];
    this.since = now;
    return { batch, since };
  }
}
