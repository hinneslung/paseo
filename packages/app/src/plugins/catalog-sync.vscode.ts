/**
 * VS Code has no plugin client UI, so catalog sync never starts there.
 * Mirrors the `startPluginCatalogSync` signature from `./catalog-sync`.
 */
export function startPluginCatalogSync(..._args: unknown[]): () => void {
  return () => undefined;
}
