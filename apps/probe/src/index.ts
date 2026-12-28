import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { SSMClient } from '@aws-sdk/client-ssm';
import { awsClientConfig, createLogger } from '@self-healing-bbs/shared';
import { cognitoClientConfig } from './login';
import { createHandler } from './probe';

export const handler = createHandler({
  config: {
    bbsUrl: process.env.BBS_URL ?? '',
    userPoolId: process.env.USER_POOL_ID ?? '',
    userPoolClientId: process.env.USER_POOL_CLIENT_ID ?? '',
    credentialsParameter: process.env.CREDENTIALS_PARAMETER ?? '',
  },
  logger: createLogger('probe'),
  cognitoClient: new CognitoIdentityProviderClient(cognitoClientConfig),
  ssmClient: new SSMClient(awsClientConfig),
  fetch,
});
