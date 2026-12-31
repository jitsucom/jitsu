/** Sentence shared by the Reverse ETL routes that take a workspace in the path. */
export const reverseWorkspaceIdNote =
  "`workspaceId` must be the workspace id (the `id` returned by `GET /api/workspace/{workspaceIdOrSlug}`), not the slug shown in the console URL: " +
  "these routes do not accept a slug.";
