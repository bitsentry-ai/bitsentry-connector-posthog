import type {
  DesktopCodeConnector,
  DesktopCodeConnectorAction,
  DesktopConnectorCodeActionContext,
  DesktopConnectorDataSourceSetupField,
  DesktopConnectorFieldDefinition,
  DesktopConnectorPersistedDataSourceSetup,
  DesktopConnectorResolveDataSourceSetupContext,
} from "@bitsentry/connector-sdk";
import { createPkceOAuthActions } from "@bitsentry/connector-sdk/oauth";
import {
  isPlainRecord,
  readRecord,
  readScalarString,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/connector-sdk/parsers";
import {
  CURRENT_CONNECTOR_CONTRACT_VERSION,
  createDataSourceAuthBuilders,
  connectorField,
  connectorSuccess,
} from "@bitsentry/connector-sdk/runtime";

import {
  POSTHOG_DEFAULT_BASE_URL,
  POSTHOG_EU_BASE_URL,
  fetchPaginatedRecords,
  formatPostHogError,
  joinPostHogPath,
  readApiBase,
  requestPostHogJson,
  requireProjectId,
} from "./http.js";
import {
  DEFAULT_QUERY_LIMIT,
  listIssueEvents,
  listIssues,
  queryIssues,
} from "./queries.js";

const LOCATION_URLS = new Map([
  ["us", POSTHOG_DEFAULT_BASE_URL],
  ["eu", POSTHOG_EU_BASE_URL],
]);
const HOST_LOCATIONS = new Map([
  ["eu.posthog.com", "eu"],
  ["us.posthog.com", "us"],
]);

function resolvePostHogLocation(location: unknown, baseUrl: unknown): string {
  const explicit = readString(location).toLowerCase();
  if (LOCATION_URLS.has(explicit) || explicit === "self_hosted") {
    return explicit;
  }
  const normalized = readString(baseUrl);
  if (normalized.length === 0) {
    return "us";
  }
  try {
    const host = new URL(normalized).host.toLowerCase();
    return HOST_LOCATIONS.get(host) ?? "self_hosted";
  } catch {
    return "self_hosted";
  }
}

function resolvePostHogErrorSourceSetup(
  context: DesktopConnectorResolveDataSourceSetupContext,
): DesktopConnectorPersistedDataSourceSetup {
  const setup = readRecord(context.setupValues);
  const authToken = readString(setup.authToken);
  const location = resolvePostHogLocation(setup.location, setup.baseUrl);
  const baseUrl = LOCATION_URLS.get(location) ?? readString(setup.baseUrl);
  if (baseUrl.length === 0) {
    throw new Error("PostHog base URL is required for self-hosted location");
  }
  const orgSlug = readString(setup.orgSlug);
  const projectIds = readStringArray(setup.projectIds);
  const configuration: Record<string, unknown> = {
    location,
    baseUrl,
    ...(orgSlug ? { orgSlug } : {}),
    ...(projectIds.length > 0 ? { projectIds } : {}),
  };
  return {
    accessTokenRef: authToken.length > 0 ? authToken : undefined,
    configuration,
  };
}

function toProjectSummary(record: Record<string, unknown>, fallbackId = "") {
  const id = readScalarString(record.id, fallbackId);
  return {
    id,
    slug: id,
    name: readScalarString(record.name, id),
    organizationId: readScalarString(record.organization),
  };
}

async function listOrganizations(context: DesktopConnectorCodeActionContext) {
  const rows = await fetchPaginatedRecords(
    context,
    "/api/organizations/",
    "organization",
  );
  const orgs = rows.map((item) => {
    const slug = readScalarString(item.id, readScalarString(item.slug));
    return {
      slug,
      name: readScalarString(item.name, readScalarString(item.slug, slug)),
    };
  });
  return connectorSuccess(
    `Fetched ${String(orgs.length)} PostHog organizations.`,
    orgs,
  );
}

async function listProjects(context: DesktopConnectorCodeActionContext) {
  const orgSlug = readString(context.input.orgSlug);
  let path = "/api/projects/";
  if (orgSlug.length > 0) {
    path = `/api/projects/?organization_id=${encodeURIComponent(orgSlug)}`;
  }
  const rows = await fetchPaginatedRecords(context, path, "project");
  return connectorSuccess(
    `Fetched ${String(rows.length)} PostHog projects.`,
    rows.map((item) => toProjectSummary(item)),
  );
}

async function getProject(context: DesktopConnectorCodeActionContext) {
  const accessToken = requireString(context.auth.accessToken, "accessToken");
  const projectId = requireProjectId(context.input.projectId);
  const url = joinPostHogPath(
    readApiBase(context.auth),
    `/api/projects/${encodeURIComponent(projectId)}/`,
  );
  const payload = await requestPostHogJson(
    url,
    accessToken,
    "PostHog project response",
    context.operation,
  );
  if (!isPlainRecord(payload)) {
    throw new Error(
      "PostHog API returned an unexpected project response shape.",
    );
  }
  const project = toProjectSummary(payload, projectId);
  return connectorSuccess(`Fetched PostHog project ${project.id}.`, project);
}

function setupField(
  key: string,
  label: string,
  control: DesktopConnectorDataSourceSetupField["control"],
  required: boolean,
  extra?: Partial<DesktopConnectorDataSourceSetupField>,
): DesktopConnectorDataSourceSetupField {
  return { key, label, required, control, ...extra };
}

function readAction(
  id: string,
  title: string,
  description: string,
  fields: DesktopConnectorFieldDefinition[],
  execute: DesktopCodeConnectorAction["execute"],
): DesktopCodeConnectorAction {
  return { id, title, description, riskLevel: "read", fields, execute };
}

const orgSlugField = connectorField("orgSlug", "Organization ID");
const projectIdField = connectorField("projectId", "Project ID", {
  required: true,
});
const issueIdField = connectorField("issueId", "Issue ID", { required: true });
const queryField = connectorField("query", "Search query", {
  defaultValue: "",
});
const projectIdsField = connectorField("projectIds", "Project IDs", {
  type: "string_array",
  defaultValue: [],
});
const limitField = connectorField("limit", "Limit", {
  type: "number",
  defaultValue: DEFAULT_QUERY_LIMIT,
});
const cursorField = connectorField("cursor", "Cursor");
const tailFields = [
  projectIdsField,
  limitField,
  cursorField,
  connectorField("since", "Since"),
  connectorField("until", "Until"),
];

const connector: DesktopCodeConnector = {
  type: "data_source",
  id: "posthog",
  name: "PostHog",
  version: "0.4.0",
  description:
    "Queries PostHog organizations, projects, exception issues, and events.",
  metadata: {
    contractVersion: CURRENT_CONNECTOR_CONTRACT_VERSION,
    dataSource: {
      sourceType: "posthog",
      setupFields: [
        setupField("authToken", "PostHog personal API key", "password", true),
        setupField("location", "Location", "select", true, {
          description: "Choose the PostHog region for this project.",
          defaultValue: "us",
          options: [
            { label: "US", value: "us" },
            { label: "EU", value: "eu" },
            { label: "Self-hosted", value: "self_hosted" },
          ],
        }),
        setupField("baseUrl", "Self-hosted PostHog base URL", "text", false, {
          description: "Only required when location is self-hosted.",
          placeholder: POSTHOG_DEFAULT_BASE_URL,
        }),
        setupField("orgSlug", "Organization ID", "text", false),
        setupField("projectIds", "Project IDs", "multiline_list", true, {
          placeholder: "177710\n177711",
        }),
      ],
      oauth: {
        envClientIdName: "POSTHOG_OAUTH_CLIENT_ID",
        envClientSecretName: "POSTHOG_OAUTH_CLIENT_SECRET",
        envRedirectUriName: "POSTHOG_OAUTH_REDIRECT_URI",
        defaultRedirectUri: "http://127.0.0.1:48174/oauth/posthog/callback",
        scopes: ["organization:read", "project:read", "query:read"],
        publicClient: true,
      },
    },
  },
  dataSource: {
    resolveSetup: resolvePostHogErrorSourceSetup,
    ...createDataSourceAuthBuilders((tokenRef, config) => {
      const token = readString(tokenRef);
      return {
        ...readRecord(config),
        ...(token ? { accessToken: token } : {}),
      };
    }),
  },
  auth: {
    fields: [
      connectorField("accessToken", "PostHog personal API key", {
        secret: true,
      }),
      connectorField("baseUrl", "PostHog base URL", {
        defaultValue: POSTHOG_DEFAULT_BASE_URL,
      }),
    ],
  },
  actions: [
    ...createPkceOAuthActions({
      providerName: "PostHog",
      resolveAuthorizeUrl: (auth) =>
        joinPostHogPath(readApiBase(auth), "/oauth/authorize/"),
      resolveTokenUrl: (auth) =>
        joinPostHogPath(readApiBase(auth), "/oauth/token/"),
      formatError: formatPostHogError,
    }),
    readAction(
      "list_organizations",
      "List PostHog organizations",
      "List organizations accessible to a PostHog token.",
      [],
      listOrganizations,
    ),
    readAction(
      "list_projects",
      "List PostHog projects",
      "List PostHog projects, optionally scoped to an organization.",
      [orgSlugField],
      listProjects,
    ),
    readAction(
      "get_project",
      "Get PostHog project",
      "Fetch one PostHog project by project ID.",
      [projectIdField],
      getProject,
    ),
    readAction(
      "query_issues",
      "Query PostHog exception issues",
      "Search exception fingerprints with HogQL.",
      [orgSlugField, projectIdsField, queryField, limitField, cursorField],
      queryIssues,
    ),
    readAction(
      "list_issues",
      "List PostHog exception issues",
      "List exception fingerprints bounded by last-seen timestamps.",
      [orgSlugField, ...tailFields],
      listIssues,
    ),
    readAction(
      "list_issue_events",
      "List PostHog issue events",
      "List exception events for one fingerprint.",
      [orgSlugField, issueIdField, ...tailFields],
      listIssueEvents,
    ),
  ],
};

export { connector };
export default connector;
