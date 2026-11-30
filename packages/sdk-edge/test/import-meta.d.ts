// The one Vite feature the tests use, declared here because the package
// compiles with no Node or Vite types.
interface ImportMeta {
  glob<T>(
    patterns: string | string[],
    options: { query: string; import: string; eager: true },
  ): Record<string, T>;
}
