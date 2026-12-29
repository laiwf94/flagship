import { z } from 'zod';
import { ATTRIBUTE_TYPES, CATALOG_LIMITS, PRIVATE_ATTRIBUTES } from './catalog.js';
import { isContextKind } from './context.js';
import { LIMITS } from './limits.js';

const sampleSchema = z.union([
  z.string().min(1).max(CATALOG_LIMITS.sampleLength),
  z.number().refine(Number.isFinite, 'must be finite'),
  z.boolean(),
]);

/** One attribute of one kind, as an SDK reports it; see CatalogAttribute. */
export const catalogAttributeSchema = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(LIMITS.attributeNameLength)
      .refine((n) => n !== PRIVATE_ATTRIBUTES, `${PRIVATE_ATTRIBUTES} is not an attribute`),
    types: z
      .array(z.enum(ATTRIBUTE_TYPES))
      .min(1)
      .max(ATTRIBUTE_TYPES.length)
      .refine((t) => new Set(t).size === t.length, 'types must be unique'),
    samples: z.array(sampleSchema).max(CATALOG_LIMITS.samplesPerAttribute).optional(),
    private: z.literal(true).optional(),
  })
  .refine((a) => a.private !== true || a.samples === undefined || a.samples.length === 0, {
    message: 'a private attribute carries no samples',
    path: ['samples'],
  })
  .refine((a) => a.name !== 'key' || a.samples === undefined || a.samples.length === 0, {
    message: 'key carries no samples',
    path: ['samples'],
  });

/**
 * The body of `POST /sdk/v1/contexts`: the kinds and attributes an SDK has
 * evaluated that it has not reported yet. Shared by the server, which stores
 * them, and the relay, which checks them before passing them on.
 */
export const catalogReportSchema = z
  .strictObject({
    kinds: z
      .array(
        z.strictObject({
          kind: z.string().refine(isContextKind, 'must be a context kind'),
          attributes: z
            .array(catalogAttributeSchema)
            .min(1)
            .max(CATALOG_LIMITS.attributesPerKind)
            .refine((list) => new Set(list.map((a) => a.name)).size === list.length, {
              message: 'attribute names must be unique within a kind',
            }),
        }),
      )
      .min(1)
      .max(CATALOG_LIMITS.kinds)
      .refine((list) => new Set(list.map((k) => k.kind)).size === list.length, {
        message: 'kinds must be unique',
      }),
  })
  .refine(
    (r) =>
      r.kinds.reduce((n, k) => n + k.attributes.length, 0) <= CATALOG_LIMITS.attributesPerReport,
    { message: `at most ${CATALOG_LIMITS.attributesPerReport} attributes in all` },
  );
