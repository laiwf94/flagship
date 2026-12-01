import type { Flag } from '@flagship/core';

type JsonValue = Flag['variants'][number]['value'];

/** One flag as evaluated for a browser: a value and variant, or an error code. */
export type BootstrapFlag =
  { value: JsonValue; variant: string; reason: string } | { reason: 'ERROR'; errorCode: string };

/**
 * The client-side flags evaluated for one context, in the shape the server's
 * /sdk/v1/evaluate answers a client key with. Hand it to the browser (see
 * `serializeBootstrap`) as the `bootstrap` option of @flagship/browser or
 * @flagship/react, so a server-rendered page hydrates with the values it was
 * rendered with.
 */
export interface Bootstrap {
  /** Ruleset version the values came from. */
  version: number;
  /** Key of the context they were evaluated for. */
  contextKey: string;
  flags: Record<string, BootstrapFlag>;
}

const UNSAFE = /[<>&\u2028\u2029]/g;
const ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

/**
 * JSON for a bootstrap that is safe to put in a page as it is: inside
 * `<script type="application/json">`, or as a JavaScript expression in a
 * `<script>`. `<`, `>` and `&` are escaped so no value can close the script
 * element or open a comment, and U+2028 and U+2029 so older engines parse
 * it as JavaScript. JSON.parse reads it back unchanged.
 */
export function serializeBootstrap(bootstrap: Bootstrap): string {
  return JSON.stringify(bootstrap).replace(UNSAFE, (c) => ESCAPES[c] ?? c);
}
