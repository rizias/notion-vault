import { z } from 'zod';

const UnknownRecordSchema = z.record(z.string(), z.unknown());

const RecordMapSchema = z
  .object({
    block: UnknownRecordSchema.optional(),
    collection: UnknownRecordSchema.optional(),
    collection_view: UnknownRecordSchema.optional(),
    discussion: UnknownRecordSchema.optional(),
    comment: UnknownRecordSchema.optional(),
    notion_user: UnknownRecordSchema.optional(),
    space: UnknownRecordSchema.optional(),
    space_view: UnknownRecordSchema.optional(),
    team: UnknownRecordSchema.optional(),
    activity: UnknownRecordSchema.optional(),
  })
  .passthrough();

export const RecordMapResponseSchema = z
  .object({
    recordMap: RecordMapSchema.optional(),
  })
  .passthrough();

export const PageChunkResponseSchema = z
  .object({
    recordMap: RecordMapSchema.optional(),
    cursor: z
      .object({
        stack: z.array(z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const QueryCollectionResponseSchema = z
  .object({
    recordMap: RecordMapSchema.optional(),
    result: z
      .object({
        reducerResults: z
          .object({
            collection_group_results: z
              .object({
                blockIds: z.array(z.string()).optional(),
                total: z.number().optional(),
                hasMore: z.boolean().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const SignedUrlsResponseSchema = z
  .object({
    signedUrls: z.array(z.string()).optional(),
  })
  .passthrough();

export const SnapshotsListResponseSchema = z
  .object({
    snapshots: z
      .array(
        z
          .object({
            space_id: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

export const ActivityLogResponseSchema = z
  .object({
    activityIds: z.array(z.string()).optional(),
    recordMap: RecordMapSchema.optional(),
  })
  .passthrough();

export const RecordValuesResponseSchema = z
  .object({
    results: z.array(z.unknown()).optional(),
  })
  .passthrough();

export const NotionUserSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    email: z.string().optional(),
    given_name: z.string().optional(),
    family_name: z.string().optional(),
    profile_photo: z.string().optional(),
  })
  .passthrough();

export const SpaceViewSchema = z
  .object({
    space_id: z.string().optional(),
    shared_page_ids: z.array(z.string()).optional(),
    private_page_ids: z.array(z.string()).optional(),
    shared_pages: z.array(z.string()).optional(),
    private_pages: z.array(z.string()).optional(),
    shared_pages_manual_sort: z.array(z.string()).optional(),
    bookmarked_pages: z.array(z.string()).optional(),
  })
  .passthrough();

export const SpaceRecordSchema = z
  .object({
    id: z.string().optional(),
    pages: z.array(z.string()).optional(),
  })
  .passthrough();

export const TeamRecordSchema = z
  .object({
    id: z.string().optional(),
    pages: z.array(z.string()).optional(),
  })
  .passthrough();

const ActivityBlockValueSchema = z
  .object({
    id: z.string().default(''),
    type: z.string().default(''),
    properties: UnknownRecordSchema.optional(),
  })
  .passthrough();

export const ActivityEditSchema = z
  .object({
    type: z.string().optional(),
    authors: z.array(z.object({ id: z.string().optional(), table: z.string().optional() }).passthrough()).optional(),
    block_id: z.string().optional(),
    timestamp: z.number().optional(),
    block_data: z
      .object({
        block_value: ActivityBlockValueSchema.optional(),
        before: z.object({ block_value: ActivityBlockValueSchema.optional() }).passthrough().optional(),
        after: z.object({ block_value: ActivityBlockValueSchema.optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const ActivityRecordSchema = z
  .object({
    id: z.string().optional(),
    type: z.string().optional(),
    start_time: z.union([z.string(), z.number()]).optional(),
    end_time: z.union([z.string(), z.number()]).optional(),
    space_id: z.string().optional(),
    edits: z.array(ActivityEditSchema).optional(),
  })
  .passthrough();

export const BlockSpaceSchema = z
  .object({
    space_id: z.string().optional(),
  })
  .passthrough();
