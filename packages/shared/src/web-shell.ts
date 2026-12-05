/** Zero-Zod runtime surface for the Web shell cold-boot bundle.
 * Importing shell primitives from this subpath avoids pulling backend and
 * page Zod schemas into the initial shell chunk. */
export * from './page-routes.js';
export * from './ui-navigation.js';
export * from './ui-presentation.js';
export * from './appearance.js';
export * from './http-failure.js';
export * from './deep-link.js';
export * from './evidence-ref.js';
export * from './feature-packs.js';
export * from './source-kinds.js';
