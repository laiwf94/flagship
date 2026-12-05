// Supplied by the bundle plugin in bundle.ts: the cases from
// packages/conformance, loaded and validated in Node and inlined as data.
declare module 'flagship:cases' {
  import type { ConformanceCase } from '@flagship/conformance/compare';
  const cases: ConformanceCase[];
  export default cases;
}
