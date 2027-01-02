import type { AppDefinition } from "./types";
// This registry is CLIENT-SAFE: it is imported by client components, so it —
// and every definition it pulls in — must stay free of Node builtins (OAuth
// handlers that need them load them lazily via `await import("node:...")`).
import { confluence } from "./confluence";
import { docker } from "./docker";
import { github } from "./github";
import { githubApp } from "./github-app";
import { gitlab } from "./gitlab";
import { bitbucket } from "./bitbucket";
import { gmail } from "./gmail";
import { jira } from "./jira";
import { googleAdmin } from "./google-admin";
import { googleAnalytics } from "./google-analytics";
import { googleCalendar } from "./google-calendar";
import { googleChat } from "./google-chat";
import { googleClassroom } from "./google-classroom";
import { googleContacts } from "./google-contacts";
import { googleDocs } from "./google-docs";
import { googleDrive } from "./google-drive";
import { googleForms } from "./google-forms";
import { googleKeep } from "./google-keep";
import { googleMeet } from "./google-meet";
import { googlePhotos } from "./google-photos";
import { googleSearchConsole } from "./google-search-console";
import { googleSheets } from "./google-sheets";
import { googleSlides } from "./google-slides";
import { googleTasks } from "./google-tasks";
import { mongodbAtlas } from "./mongodb-atlas";
import { notion } from "./notion";
import { resend } from "./resend";
import { todoist } from "./todoist";
import { vertexAi } from "./vertex-ai";
import { youtube } from "./youtube";
import { cloudflare } from "./cloudflare";
import { flyio } from "./flyio";
import { dropbox } from "./dropbox";
import { supabase } from "./supabase";
import { aws } from "./aws";
import { linkedin } from "./linkedin";
import { trello } from "./trello";
import { monday } from "./monday";
import { vercel } from "./vercel";
import { jfrogArtifactory } from "./jfrog-artifactory";
import { datadog } from "./datadog";
import { outlookMail } from "./outlook-mail";
import { outlookCalendar } from "./outlook-calendar";
import { microsoftWord } from "./microsoft-word";
import { microsoftOnenote } from "./microsoft-onenote";
import { awsRole } from "./aws-role";
import { affinity } from "./affinity";
import { zoom } from "./zoom";
import { sentry } from "./sentry";
import { granola } from "./granola";
import { hubspot } from "./hubspot";
import { linear } from "./linear";
import { attio } from "./attio";
import { apolloIo } from "./apollo-io";
import { appStoreConnect } from "./app-store-connect";
import { posthog } from "./posthog";
import { clay } from "./clay";
import { x } from "./x";
import { fathom } from "./fathom";
import { fireflies } from "./fireflies";
import { timeless } from "./timeless";
import { circleback } from "./circleback";
import { heyreach } from "./heyreach";
import { zohoCrm } from "./zoho-crm";
import { snowflake } from "./snowflake";
import { postgres } from "./postgres";
import { stripe } from "./stripe";
import { navan } from "./navan";
import { salesforce } from "./salesforce";
import { pylon } from "./pylon";
import { pagerduty } from "./pagerduty";
import { coralogix } from "./coralogix";
import { onyx } from "./onyx";
import { twilio } from "./twilio";
import { dripify } from "./dripify";
import { webflow } from "./webflow";
import { tavily } from "./tavily";
import { zendesk } from "./zendesk";
import { contextDev } from "./context-dev";

const staticApps: AppDefinition[] = [
  salesforce,
  gmail,
  github,
  githubApp,
  gitlab,
  bitbucket,
  googleDrive,
  googleCalendar,
  googleChat,
  googleContacts,
  resend,
  googleAdmin,
  googleAnalytics,
  googleClassroom,
  googleDocs,
  googleForms,
  googleMeet,
  googlePhotos,
  googleSearchConsole,
  googleSheets,
  googleSlides,
  googleTasks,
  googleKeep,
  notion,
  jira,
  confluence,
  docker,
  youtube,
  vertexAi,
  todoist,
  cloudflare,
  flyio,
  dropbox,
  aws,
  monday,
  mongodbAtlas,
  supabase,
  linkedin,
  trello,
  vercel,
  jfrogArtifactory,
  datadog,
  outlookMail,
  outlookCalendar,
  microsoftWord,
  microsoftOnenote,
  awsRole,
  affinity,
  zoom,
  sentry,
  hubspot,
  granola,
  linear,
  attio,
  apolloIo,
  appStoreConnect,
  posthog,
  clay,
  x,
  fathom,
  fireflies,
  timeless,
  circleback,
  heyreach,
  zohoCrm,
  snowflake,
  postgres,
  stripe,
  navan,
  pylon,
  pagerduty,
  coralogix,
  onyx,
  twilio,
  dripify,
  webflow,
  tavily,
  zendesk,
  contextDev,
];

export const getApps = (): AppDefinition[] => [...staticApps];

export const getApp = (id: string): AppDefinition | undefined =>
  getApps().find((app) => app.id === id);
