export type {
  AppTool,
  AppToolGroup,
  AppPermissionLevel,
  AppPermissionSetting,
  AppPermissionDefinition,
  AppToolSummary,
  AppToolGroupSummary,
  AppPermissionDefinitionSummary,
} from "./types";
export {
  mapRuleActionToPermission,
  allGroupTools,
  hostPatternsOf,
  toAppPermissionDefinitionSummary,
} from "./types";

import type { AppPermissionDefinition } from "./types";
import { awsPermissions } from "./aws";
import { cloudflarePermissions } from "./cloudflare";
import { confluencePermissions } from "./confluence";
import { dockerPermissions } from "./docker";
import { flyioPermissions } from "./flyio";
import { dropboxPermissions } from "./dropbox";
import { githubPermissions, githubAppPermissions } from "./github";
import { gitlabPermissions } from "./gitlab";
import { bitbucketPermissions } from "./bitbucket";
import { gmailPermissions } from "./gmail";
import { googleAdminPermissions } from "./google-admin";
import { googleAnalyticsPermissions } from "./google-analytics";
import { googleCalendarPermissions } from "./google-calendar";
import { googleChatPermissions } from "./google-chat";
import { googleClassroomPermissions } from "./google-classroom";
import { googleContactsPermissions } from "./google-contacts";
import { googleDocsPermissions } from "./google-docs";
import { googleDrivePermissions } from "./google-drive";
import { googleFormsPermissions } from "./google-forms";
import { googleKeepPermissions } from "./google-keep";
import { googleMeetPermissions } from "./google-meet";
import { googlePhotosPermissions } from "./google-photos";
import { googleSearchConsolePermissions } from "./google-search-console";
import { googleSheetsPermissions } from "./google-sheets";
import { googleSlidesPermissions } from "./google-slides";
import { googleTasksPermissions } from "./google-tasks";
import { jiraPermissions } from "./jira";
import { mongodbAtlasPermissions } from "./mongodb-atlas";
import { notionPermissions } from "./notion";
import { postgresPermissions } from "./postgres";
import { supabasePermissions } from "./supabase";
import { resendPermissions } from "./resend";
import { todoistPermissions } from "./todoist";
import { vertexAiPermissions } from "./vertex-ai";
import { youtubePermissions } from "./youtube";
import { linkedinPermissions } from "./linkedin";
import { trelloPermissions } from "./trello";
import { mondayPermissions } from "./monday";
import { vercelPermissions } from "./vercel";
import { affinityPermissions } from "./affinity";
import { awsRolePermissions } from "./aws-role";
import { datadogPermissions } from "./datadog";
import { microsoftWordPermissions } from "./microsoft-word";
import { microsoftOnenotePermissions } from "./microsoft-onenote";
import { outlookCalendarPermissions } from "./outlook-calendar";
import { outlookMailPermissions } from "./outlook-mail";
import { zoomPermissions } from "./zoom";
import { sentryPermissions } from "./sentry";
import { granolaPermissions } from "./granola";
import { hubspotPermissions } from "./hubspot";
import { linearPermissions } from "./linear";
import { attioPermissions } from "./attio";
import { apolloIoPermissions } from "./apollo-io";
import { appStoreConnectPermissions } from "./app-store-connect";
import { posthogPermissions } from "./posthog";
import { clayPermissions } from "./clay";
import { xPermissions } from "./x";
import { fathomPermissions } from "./fathom";
import { firefliesPermissions } from "./fireflies";
import { timelessPermissions } from "./timeless";
import { circlebackPermissions } from "./circleback";
import { heyreachPermissions } from "./heyreach";
import { zohoCrmPermissions } from "./zoho-crm";
import { snowflakePermissions } from "./snowflake";
import { stripePermissions } from "./stripe";
import { salesforcePermissions } from "./salesforce";
import { navanPermissions } from "./navan";
import { pylonPermissions } from "./pylon";
import { pagerdutyPermissions } from "./pagerduty";
import { coralogixPermissions } from "./coralogix";
import { onyxPermissions } from "./onyx";
import { twilioPermissions } from "./twilio";
import { dripifyPermissions } from "./dripify";
import { webflowPermissions } from "./webflow";
import { tavilyPermissions } from "./tavily";
import { zendeskPermissions } from "./zendesk";
import { contextDevPermissions } from "./context-dev";

const permissionRegistry = new Map<string, AppPermissionDefinition>();

const register = (def: AppPermissionDefinition) => {
  permissionRegistry.set(def.provider, def);
};

export const getAppPermissionDefinition = (
  provider: string,
): AppPermissionDefinition | undefined => permissionRegistry.get(provider);

export const getAppPermissionDefinitions = (): AppPermissionDefinition[] => [
  ...permissionRegistry.values(),
];

export const registerAppPermission = register;

register(awsPermissions);
register(cloudflarePermissions);
register(gmailPermissions);
register(githubPermissions);
register(githubAppPermissions);
register(gitlabPermissions);
register(bitbucketPermissions);
register(googleDrivePermissions);
register(googleCalendarPermissions);
register(googleChatPermissions);
register(googleContactsPermissions);
register(googleSheetsPermissions);
register(googleDocsPermissions);
register(googleSlidesPermissions);
register(googleAdminPermissions);
register(googleAnalyticsPermissions);
register(googleClassroomPermissions);
register(googleFormsPermissions);
register(googleMeetPermissions);
register(googlePhotosPermissions);
register(googleSearchConsolePermissions);
register(googleTasksPermissions);
register(googleKeepPermissions);
register(youtubePermissions);
register(jiraPermissions);
register(confluencePermissions);
register(dockerPermissions);
register(resendPermissions);
register(todoistPermissions);
register(vertexAiPermissions);
register(mongodbAtlasPermissions);
register(notionPermissions);
register(postgresPermissions);
register(flyioPermissions);
register(dropboxPermissions);
register(supabasePermissions);
register(linkedinPermissions);
register(trelloPermissions);
register(mondayPermissions);
register(vercelPermissions);
register(affinityPermissions);
register(awsRolePermissions);
register(datadogPermissions);
register(microsoftWordPermissions);
register(microsoftOnenotePermissions);
register(outlookCalendarPermissions);
register(outlookMailPermissions);
register(zoomPermissions);
register(sentryPermissions);
register(hubspotPermissions);
register(granolaPermissions);
register(linearPermissions);
register(attioPermissions);
register(apolloIoPermissions);
register(appStoreConnectPermissions);
register(posthogPermissions);
register(clayPermissions);
register(xPermissions);
register(fathomPermissions);
register(firefliesPermissions);
register(timelessPermissions);
register(circlebackPermissions);
register(heyreachPermissions);
register(zohoCrmPermissions);
register(snowflakePermissions);
register(stripePermissions);
register(salesforcePermissions);
register(navanPermissions);
register(pylonPermissions);
register(pagerdutyPermissions);
register(coralogixPermissions);
register(onyxPermissions);
register(twilioPermissions);
register(dripifyPermissions);
register(webflowPermissions);
register(tavilyPermissions);
register(zendeskPermissions);
register(contextDevPermissions);
