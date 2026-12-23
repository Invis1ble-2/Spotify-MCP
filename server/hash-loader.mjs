// Backwards-compatible wrapper — core introspection now lives in bundle-scanner.mjs
export {
  DEFAULT_METADATA_KINDS,
  loadCompatCache,
  loadGraphQLHashes,
  loadSearchGraphQLHashes,
  mergeRuntimeCompatReport,
  saveCompatCache,
  scanSpotifyBundles,
  TARGET_GRAPHQL_QUERIES,
} from './bundle-scanner.mjs';
