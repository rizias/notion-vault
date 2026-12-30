import { z } from 'zod';

export const FindingBoundaryModeSchema = z.enum(['secret_only', 'credentials', 'full_url', 'full_value']);
export type FindingBoundaryMode = z.infer<typeof FindingBoundaryModeSchema>;

export const PrivacyFindingItemSchema = z.object({
  itemKind: z.enum(['finding', 'namesake']),
  id: z.string(),
  pageId: z.string(),
  pageTitle: z.string(),
  kind: z.string(),
  status: z.enum(['pending', 'confirmed', 'allowed']),
  fingerprint: z.string(),
  preview: z.string(),
  lineContext: z.string(),
  lineMatchStart: z.number(),
  lineMatchEnd: z.number(),
  lineNumber: z.number().optional(),
  boundary: FindingBoundaryModeSchema,
  boundaryOptions: z.array(z.object({ mode: FindingBoundaryModeSchema, value: z.string() })),
  duplicateCount: z.number(),
  isGlobal: z.boolean().optional(),
  mentionText: z.string().optional(),
  userId: z.string().optional(),
  pseudonym: z.string().optional(),
  otherNamesakeCount: z.number().optional(),
});
export type PrivacyFindingItem = z.infer<typeof PrivacyFindingItemSchema>;

export const PrivacyFindingsPayloadSchema = z.object({
  items: z.array(PrivacyFindingItemSchema),
  total: z.number(),
  rawTotal: z.number(),
  namesakeCount: z.number(),
  page: z.number(),
  pageSize: z.number(),
});

export const PrivacyPersonItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  isSecret: z.boolean(),
  pseudonym: z.string().nullable(),
  aliases: z.array(z.string()),
  hasNamesake: z.boolean(),
  mentionCount: z.number(),
  pages: z.array(z.object({ id: z.string(), title: z.string() })),
  localOverrides: z.array(z.object({ pageId: z.string(), pageTitle: z.string(), mode: z.enum(['show', 'hide']) })),
});
export type PrivacyPersonItem = z.infer<typeof PrivacyPersonItemSchema>;

export const PrivacyPeoplePayloadSchema = z.object({
  users: z.array(PrivacyPersonItemSchema),
  total: z.number(),
  allTotal: z.number(),
  hiddenTotal: z.number(),
  page: z.number(),
  pageSize: z.number(),
});

export const PersonMentionRoleSchema = z.enum(['text', 'email', 'table', 'author']);
export type PersonMentionRole = z.infer<typeof PersonMentionRoleSchema>;

export const PrivacyPersonPagesPayloadSchema = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), roles: z.array(PersonMentionRoleSchema) })),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
});

export const PrivacyPagesAndBlocksPayloadSchema = z.object({
  lockedPages: z.array(z.object({ id: z.string(), title: z.string(), lock: z.string() })),
  hiddenBlocks: z.array(
    z.object({ pageId: z.string(), pageTitle: z.string(), blockId: z.string(), createdAt: z.string() }),
  ),
  phrases: z.array(
    z.object({
      id: z.string(),
      pageId: z.string().nullable(),
      pageTitle: z.string().nullable(),
      phrase: z.string(),
      createdAt: z.string(),
    }),
  ),
  overrides: z.array(
    z.object({
      pageId: z.string(),
      pageTitle: z.string(),
      userId: z.string(),
      userName: z.string(),
      pseudonym: z.string().nullable(),
      mode: z.enum(['show', 'hide']),
      updatedAt: z.string(),
    }),
  ),
});

export const PrivacyTablesAndFilesPayloadSchema = z.object({
  secretDatabases: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      pageId: z.string().nullable(),
      pageTitle: z.string(),
      secretColumns: z.array(z.object({ key: z.string(), name: z.string() })),
    }),
  ),
  privateAssets: z.array(
    z.object({
      id: z.string(),
      pageId: z.string(),
      pageTitle: z.string(),
      originalName: z.string(),
      autoSecretReason: z.string().nullable(),
      storageZone: z.string().nullable(),
    }),
  ),
});

export const PrivacyHistoryPayloadSchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      action: z.string(),
      targetLabel: z.string(),
      detail: z.string(),
      revertJson: z.string().nullable(),
      pageId: z.string().nullable().optional(),
      createdAt: z.string(),
    }),
  ),
});

export const ImportPrivacyDefaultsSchema = z.object({
  hideSecretsValueOnly: z.boolean(),
  hideNewPeople: z.boolean(),
  hideSecretTextAssets: z.boolean(),
  hideExtraContacts: z.boolean(),
});
export type ImportPrivacyDefaults = z.infer<typeof ImportPrivacyDefaultsSchema>;

export const PageUserItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  isSecret: z.boolean(),
  pseudonym: z.string().nullable(),
  localOverride: z.enum(['show', 'hide']).nullable(),
  effectiveSecret: z.boolean(),
  hasNamesake: z.boolean(),
});
export type PageUserItem = z.infer<typeof PageUserItemSchema>;

export const NamesakeWarningItemSchema = z.object({
  pageId: z.string(),
  mentionText: z.string(),
  userId: z.string(),
  userName: z.string(),
  pseudonym: z.string(),
  otherNamesakeCount: z.number(),
  count: z.number(),
});
export type NamesakeWarningItem = z.infer<typeof NamesakeWarningItemSchema>;
