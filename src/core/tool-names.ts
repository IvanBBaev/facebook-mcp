// The tool names that `core` and `api` code refers to (C10, ARC-04).
//
// These layers sit below `tools/`, where the names are declared, yet their error
// guidance points the model at a tool to run next. Every such name comes from
// this map, so a rename (V3-D5) is one edit here and a name that no longer exists
// fails `tool-names.test.ts`, which checks every value against `manifest.json`.
//
// The key says what the caller means and stays put; a rename changes only the
// value. Whether a named tool is ENABLED depends on the deployment and is not
// known here: `src/server/errors.ts` drops advice to run a disabled tool.
//
// Import this module directly. It imports nothing, so it can never be part of an
// import cycle. `scripts/fitness.mjs` counts tool-name literals everywhere else in
// `src/core` and `src/api`; the counts only go down.

export const TOOL_NAMES = {
  // core
  whoami: 'facebook_whoami',
  usage: 'facebook_usage',
  listPages: 'facebook_list_pages',
  getPage: 'facebook_get_page',

  // posts and media
  listPosts: 'facebook_list_posts',
  getPost: 'facebook_get_post',
  updatePost: 'facebook_update_post',
  deletePost: 'facebook_delete_post',
  listScheduledPosts: 'facebook_list_scheduled_posts',
  listAlbums: 'facebook_list_albums',
  listReels: 'facebook_list_reels',
  listStories: 'facebook_list_stories',
  getVideoStatus: 'facebook_get_video_status',

  // insights
  pageInsights: 'facebook_get_page_insights',
  postInsights: 'facebook_get_posts_insights',
  reelInsights: 'facebook_get_reel_insights',

  // comments and saved replies
  listComments: 'facebook_list_comments',
  getComment: 'facebook_get_comment',
  replyToComment: 'facebook_reply_to_comment',
  privateReply: 'facebook_send_private_reply',
  listSavedReplies: 'facebook_list_saved_replies',
  deleteSavedReply: 'facebook_delete_saved_reply',

  // messages
  listConversations: 'facebook_list_conversations',
  getConversation: 'facebook_get_conversation',
  uploadMessageAttachment: 'facebook_upload_message_attachment',

  // ads
  listCampaigns: 'facebook_list_campaigns',
  getAdObject: 'facebook_get_ad_object',
  updateAdObject: 'facebook_update_ad_object',
  archiveAdObject: 'facebook_archive_ad_object',
  deleteAdObject: 'facebook_delete_ad_object',
  getAdSetTargeting: 'facebook_get_ad_set_targeting',
  adsInsights: 'facebook_get_ads_insights',
  adsReportStatus: 'facebook_get_ads_report_status',
} as const;

/** A tool name that `core` or `api` code may point the model at. */
export type ToolName = (typeof TOOL_NAMES)[keyof typeof TOOL_NAMES];
