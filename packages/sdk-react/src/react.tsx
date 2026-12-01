import type { Bootstrap, Detail, Value } from '@flagship/browser';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { FlagStore, MISSING, type Entry, type FlagSource, type Kind } from './store.js';

const StoreContext = createContext<FlagStore | null>(null);

export interface FlagshipProviderProps {
  /**
   * The client to read live values from, usually a BrowserClient. Leave it
   * out when rendering on the server: the hooks then serve `bootstrap`.
   */
  client?: FlagSource | undefined;
  /**
   * The values the page is rendered with, from @flagship/node `bootstrap()`.
   * The server renders with them and the browser hydrates with them, so the
   * markup matches; live values that differ render right after. Only the
   * first one given is used.
   */
  bootstrap?: Bootstrap | undefined;
  children?: ReactNode;
}

/** Makes flags available to the hooks below it. */
export function FlagshipProvider({ client, bootstrap, children }: FlagshipProviderProps) {
  const [initial] = useState(bootstrap);
  const store = useMemo(() => new FlagStore(client, initial), [client, initial]);
  useEffect(() => store.attach(), [store]);
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

function useStore(): FlagStore {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('flagship hooks need a <FlagshipProvider> above them');
  return store;
}

function kindOf(fallback: Value): Kind {
  const t = typeof fallback;
  return t === 'boolean' || t === 'string' || t === 'number' ? t : 'json';
}

function useSubscribeKey(store: FlagStore, key: string) {
  return useCallback((cb: () => void) => store.subscribe([key], cb), [store, key]);
}

/** One exposure when a value is first shown and each time it changes. */
function useExpose(store: FlagStore, key: string, shown: unknown, ok: boolean): void {
  useEffect(() => {
    if (ok) store.client?.expose(key);
  }, [store, key, shown, ok]);
}

function useEntry(key: string, kind: Kind): Entry {
  const store = useStore();
  const entry = useSyncExternalStore(
    useSubscribeKey(store, key),
    () => store.entry('live', key, kind),
    () => store.entry('server', key, kind),
  );
  useExpose(store, key, entry, entry.errorCode === undefined);
  return entry;
}

/**
 * The value of a flag, or `fallback` when it is missing, failed, or of
 * another type than `fallback`. The component re-renders only when this
 * flag's value changes.
 */
export function useFlag(key: string, fallback: boolean): boolean;
export function useFlag(key: string, fallback: string): string;
export function useFlag(key: string, fallback: number): number;
export function useFlag<T extends Value>(key: string, fallback: T): T;
export function useFlag(key: string, fallback: Value): Value {
  const store = useStore();
  const kind = kindOf(fallback);
  const value = useSyncExternalStore(
    useSubscribeKey(store, key),
    () => store.value('live', key, kind),
    () => store.value('server', key, kind),
  );
  useExpose(store, key, value, value !== MISSING);
  return value === MISSING ? fallback : value;
}

/** Like useFlag, with the variant, the reason and any error code. */
export function useFlagDetail(key: string, fallback: boolean): Detail<boolean>;
export function useFlagDetail(key: string, fallback: string): Detail<string>;
export function useFlagDetail(key: string, fallback: number): Detail<number>;
export function useFlagDetail<T extends Value>(key: string, fallback: T): Detail<T>;
export function useFlagDetail(key: string, fallback: Value): Detail<Value> {
  const entry = useEntry(key, kindOf(fallback));
  return useMemo(
    () => (entry.errorCode === undefined ? entry : { ...entry, value: fallback }),
    [entry, fallback],
  );
}

/**
 * Values of several flags, leaving out any that are missing or failed. The
 * component re-renders when one of them changes, and an exposure is
 * recorded for each. With no keys, every flag: for debugging panels, so it
 * re-renders on any change and records no exposures.
 */
export function useFlags(keys?: readonly string[]): Readonly<Record<string, Value>> {
  const store = useStore();
  const list = keys === undefined ? null : [...new Set(keys)];
  const id = list === null ? null : list.join('\u0000');
  // The list is rebuilt each render; `id` is what identifies it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stable = useMemo(() => list, [id]);
  const subscribe = useCallback((cb: () => void) => store.subscribe(stable, cb), [store, stable]);
  const values = useSyncExternalStore(
    subscribe,
    () => store.values('live', stable),
    () => store.values('server', stable),
  );
  useEffect(() => {
    if (stable === null) return;
    for (const k of Object.keys(values)) store.client?.expose(k);
  }, [store, stable, values]);
  return values;
}

/** The client given to the provider, for track() and identify(); undefined on the server. */
export function useFlagship(): FlagSource | undefined {
  return useStore().client;
}
