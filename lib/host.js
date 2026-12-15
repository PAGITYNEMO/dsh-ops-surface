/**
 * The entire host surface this plugin needs, as structural types.
 *
 * Deliberately smaller than the product's own type packages: the plugin is a
 * leaf. If a host does not satisfy this shape, the plugin has no business
 * loading at all, and the compiler says so without importing host values.
 * @module dsh-ops-surface/host
 */
export {};
