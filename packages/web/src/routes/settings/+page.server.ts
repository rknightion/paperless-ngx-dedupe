import {
  getDedupConfig,
  getDashboard,
  getAiConfig,
  DEFAULT_EXTRACTION_PROMPT,
  DEFAULT_TAG_ALIAS_MAP,
  getAutomationSettings,
  getWebhookSyncSettings,
  getMaintenanceReport,
} from '@paperless-dedupe/core';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const dedupConfig = getDedupConfig(locals.db);
  const dashboard = getDashboard(locals.db);

  const aiConfig = locals.config.AI_ENABLED ? getAiConfig(locals.db) : null;

  return {
    accessProtectionEnabled: locals.config.APP_AUTH_MODE !== 'none',
    dedupConfig,
    connection: {
      url: locals.config.PAPERLESS_URL,
      publicUrl: locals.config.PAPERLESS_PUBLIC_URL,
      apiToken: { configured: Boolean(locals.config.PAPERLESS_API_TOKEN) },
      username: { configured: Boolean(locals.config.PAPERLESS_USERNAME) },
      password: { configured: Boolean(locals.config.PAPERLESS_PASSWORD) },
    },
    system: {
      totalDocuments: dashboard.totalDocuments,
      duplicateGroups: dashboard.pendingGroups,
    },
    aiEnabled: locals.config.AI_ENABLED,
    aiConfig,
    isDefaultPrompt: aiConfig ? aiConfig.promptTemplate === DEFAULT_EXTRACTION_PROMPT : true,
    isDefaultTagAliasMap: aiConfig ? aiConfig.tagAliasMap === DEFAULT_TAG_ALIAS_MAP : true,
    hasOpenAiKey: !!locals.config.AI_OPENAI_API_KEY,
    hasCustomAiBaseUrl: Boolean(locals.config.AI_OPENAI_BASE_URL),
    aiApiStyle: locals.config.AI_OPENAI_API_STYLE,
    automation: getAutomationSettings(locals.sqlite),
    webhookSync: {
      ...getWebhookSyncSettings(locals.sqlite),
      apiTokenConfigured: Boolean(locals.config.APP_API_TOKEN),
    },
    maintenance: getMaintenanceReport(locals.sqlite),
  };
};
