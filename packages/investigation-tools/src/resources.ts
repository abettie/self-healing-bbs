import {
  GetApiCommand,
  GetAuthorizersCommand,
  GetIntegrationsCommand,
  GetRoutesCommand,
  GetStagesCommand,
} from '@aws-sdk/client-apigatewayv2';
import { GetDistributionConfigCommand, type CacheBehavior } from '@aws-sdk/client-cloudfront';
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
} from '@aws-sdk/client-iam';
import {
  GetAccountSettingsCommand,
  GetAliasCommand,
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  GetPolicyCommand,
} from '@aws-sdk/client-lambda';
import { z } from 'zod';
import { defineTool } from './tool';
import { isRecord, parseJson } from './values';

const VISIBLE_VARIABLES = new Set([
  'CONFIG_PATH',
  'POSTS_TABLE_NAME',
  'BBS_URL',
  'USER_POOL_ID',
  'USER_POOL_CLIENT_ID',
  'CREDENTIALS_PARAMETER',
  'NODE_OPTIONS',
]);
const MAX_LIST = 30;

export const getLambdaConfig = defineTool({
  name: 'get_lambda_config',
  description:
    'bbs-api か probe の、live が指す version の設定、同時実行数の予約とアカウントの上限、呼び出しを許可する policy を返します。throttle、timeout、権限、環境変数の誤りを調べるときに使います。環境変数は、名前をすべて返し、値は URL や table 名などの許可したものだけを返します。コードの中身は返しません。',
  schema: z.strictObject({ function: z.enum(['bbs-api', 'probe']).describe('関数') }),
  run: async (input, { clients, targets, signal }) => {
    const FunctionName = targets.functions[input.function];
    const options = { abortSignal: signal };
    const [config, alias, concurrency, account, policy] = await Promise.all([
      clients.lambda.send(
        new GetFunctionConfigurationCommand({ FunctionName, Qualifier: 'live' }),
        options,
      ),
      clients.lambda.send(new GetAliasCommand({ FunctionName, Name: 'live' }), options),
      clients.lambda.send(new GetFunctionConcurrencyCommand({ FunctionName }), options),
      clients.lambda.send(new GetAccountSettingsCommand({}), options),
      clients.lambda
        .send(new GetPolicyCommand({ FunctionName, Qualifier: 'live' }), options)
        .catch((error: unknown) => {
          if (error instanceof Error && error.name === 'ResourceNotFoundException') return null;
          throw error;
        }),
    ]);
    const document = parseJson(policy?.Policy ?? '');

    return {
      data: {
        version: alias.FunctionVersion,
        routing: alias.RoutingConfig?.AdditionalVersionWeights ?? null,
        runtime: config.Runtime,
        handler: config.Handler,
        timeout_seconds: config.Timeout,
        memory_mb: config.MemorySize,
        last_modified: config.LastModified,
        state: config.State,
        state_reason_code: config.StateReasonCode,
        last_update_status: config.LastUpdateStatus,
        role: config.Role,
        environment: Object.fromEntries(
          Object.entries(config.Environment?.Variables ?? {}).map(([name, value]) => [
            name,
            VISIBLE_VARIABLES.has(name) ? value : '[HIDDEN]',
          ]),
        ),
        reserved_concurrency: concurrency.ReservedConcurrentExecutions ?? null,
        account_concurrency: {
          ConcurrentExecutions: account.AccountLimit?.ConcurrentExecutions,
          UnreservedConcurrentExecutions: account.AccountLimit?.UnreservedConcurrentExecutions,
        },
        invoke_policy: isRecord(document) ? document.Statement : null,
      },
      notes: [
        'reserved_concurrency は、null なら予約なし（アカウントの空きを使う）、0 ならすべての呼び出しを拒否する',
      ],
    };
  },
});

const decodePolicy = (document: string | undefined) =>
  document === undefined ? undefined : parseJson(decodeURIComponent(document));

export const getBbsApiPermissions = defineTool({
  name: 'get_bbs_api_permissions',
  description:
    'bbs-api の実行 role の信頼 policy、inline policy の中身、付いている管理 policy の名前、permissions boundary を返します。DynamoDB や SSM の AccessDeniedException が出ているときに、infra/bbs-api.tf と比べて権限の欠落や拒否を調べます。管理 policy の中身と、ほかの role は返しません。入力はありません。',
  schema: z.strictObject({}),
  // policy は途中で切ると読めない
  maxStringLength: Infinity,
  run: async (_input, { clients, targets, signal }) => {
    const RoleName = targets.bbsApiRoleName;
    const options = { abortSignal: signal };

    const inlineNames = async () => {
      const names: string[] = [];
      let Marker: string | undefined;
      do {
        const page = await clients.iam.send(
          new ListRolePoliciesCommand({ RoleName, Marker }),
          options,
        );
        names.push(...(page.PolicyNames ?? []));
        Marker = page.IsTruncated ? page.Marker : undefined;
      } while (Marker);
      return names;
    };
    const attachedNames = async () => {
      const names: (string | undefined)[] = [];
      let Marker: string | undefined;
      do {
        const page = await clients.iam.send(
          new ListAttachedRolePoliciesCommand({ RoleName, Marker }),
          options,
        );
        names.push(...(page.AttachedPolicies ?? []).map(({ PolicyName }) => PolicyName));
        Marker = page.IsTruncated ? page.Marker : undefined;
      } while (Marker);
      return names;
    };

    const [{ Role }, inline, attached] = await Promise.all([
      clients.iam.send(new GetRoleCommand({ RoleName }), options),
      inlineNames(),
      attachedNames(),
    ]);
    const policies = await Promise.all(
      inline.map(async (PolicyName) => {
        const { PolicyDocument } = await clients.iam.send(
          new GetRolePolicyCommand({ RoleName, PolicyName }),
          options,
        );
        return { name: PolicyName, document: decodePolicy(PolicyDocument) };
      }),
    );

    return {
      data: {
        trust_policy: decodePolicy(Role?.AssumeRolePolicyDocument),
        permissions_boundary: Role?.PermissionsBoundary?.PermissionsBoundaryArn ?? null,
        attached_policies: attached,
      },
      items: { key: 'inline_policies', values: policies },
    };
  },
});

const behavior = (pathPattern: string | undefined, item: Partial<CacheBehavior>) => ({
  path_pattern: pathPattern,
  origin_id: item.TargetOriginId,
  allowed_methods: item.AllowedMethods?.Items,
  cache_policy_id: item.CachePolicyId,
  origin_request_policy_id: item.OriginRequestPolicyId,
  function_count: item.FunctionAssociations?.Quantity ?? 0,
});

export const getRequestPathConfig = defineTool({
  name: 'get_request_path_config',
  description:
    '要求が bbs-api に届くまでの設定を返します。CloudFront の origin と behavior、HTTP API の route、integration、authorizer、stage が含まれます。Lambda が起動していないのに 4xx や 5xx が返るときに、infra のコードと比べて使います。custom header と stage variables は名前だけで、値は返しません。入力はありません。',
  schema: z.strictObject({}),
  run: async (_input, { clients, targets, signal }) => {
    const ApiId = targets.apiId;
    const options = { abortSignal: signal };
    const page = { ApiId, MaxResults: String(MAX_LIST) };
    const [{ DistributionConfig }, api, routes, integrations, authorizers, stages] =
      await Promise.all([
        clients.cloudfront.send(
          new GetDistributionConfigCommand({ Id: targets.distributionId }),
          options,
        ),
        clients.apigateway.send(new GetApiCommand({ ApiId }), options),
        clients.apigateway.send(new GetRoutesCommand(page), options),
        clients.apigateway.send(new GetIntegrationsCommand(page), options),
        clients.apigateway.send(new GetAuthorizersCommand(page), options),
        clients.apigateway.send(new GetStagesCommand(page), options),
      ]);

    let truncated = false;
    const limit = <T>(items: T[] = [], more?: string) => {
      truncated ||= items.length > MAX_LIST || more !== undefined;
      return items.slice(0, MAX_LIST);
    };

    return {
      data: {
        cloudfront: {
          enabled: DistributionConfig?.Enabled,
          aliases: DistributionConfig?.Aliases?.Items,
          origins: limit(DistributionConfig?.Origins?.Items).map((origin) => ({
            id: origin.Id,
            domain_name: origin.DomainName,
            protocol_policy: origin.CustomOriginConfig?.OriginProtocolPolicy,
            custom_header_names: (origin.CustomHeaders?.Items ?? []).map((h) => h.HeaderName),
          })),
          behaviors: [
            behavior('default', DistributionConfig?.DefaultCacheBehavior ?? {}),
            ...limit(DistributionConfig?.CacheBehaviors?.Items).map((item) =>
              behavior(item.PathPattern, item),
            ),
          ],
        },
        api: {
          name: api.Name,
          protocol_type: api.ProtocolType,
          disable_execute_api_endpoint: api.DisableExecuteApiEndpoint,
        },
        routes: limit(routes.Items, routes.NextToken).map((route) => ({
          route_key: route.RouteKey,
          target: route.Target,
          authorization_type: route.AuthorizationType,
          authorizer_id: route.AuthorizerId,
          authorization_scopes: route.AuthorizationScopes,
        })),
        integrations: limit(integrations.Items, integrations.NextToken).map((integration) => ({
          id: integration.IntegrationId,
          type: integration.IntegrationType,
          method: integration.IntegrationMethod,
          uri: integration.IntegrationUri,
          payload_format_version: integration.PayloadFormatVersion,
          timeout_ms: integration.TimeoutInMillis,
        })),
        authorizers: limit(authorizers.Items, authorizers.NextToken).map((authorizer) => ({
          id: authorizer.AuthorizerId,
          name: authorizer.Name,
          type: authorizer.AuthorizerType,
          identity_source: authorizer.IdentitySource,
          issuer: authorizer.JwtConfiguration?.Issuer,
          audience: authorizer.JwtConfiguration?.Audience,
        })),
        stages: limit(stages.Items, stages.NextToken).map((stage) => ({
          name: stage.StageName,
          auto_deploy: stage.AutoDeploy,
          throttle: {
            rate_limit: stage.DefaultRouteSettings?.ThrottlingRateLimit,
            burst_limit: stage.DefaultRouteSettings?.ThrottlingBurstLimit,
          },
          last_deployment_message: stage.LastDeploymentStatusMessage,
          stage_variable_names: Object.keys(stage.StageVariables ?? {}),
        })),
      },
      truncated,
    };
  },
});
