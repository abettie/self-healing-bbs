import { AdminInitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { awsClientConfig } from '@self-healing-bbs/shared';
import type { Credentials } from './credentials';
import { ProbeError } from './probe-error';

// Cognito の認証は password の照合に時間がかかるので、待つ時間を延ばす
export const cognitoClientConfig = {
  ...awsClientConfig,
  requestHandler: { ...awsClientConfig.requestHandler, requestTimeout: 3000 },
};

export const login = async ({
  client,
  userPoolId,
  clientId,
  credentials: { username, password },
}: {
  client: CognitoIdentityProviderClient;
  userPoolId: string;
  clientId: string;
  credentials: Credentials;
}): Promise<string> => {
  const { AuthenticationResult, ChallengeName } = await client.send(
    new AdminInitiateAuthCommand({
      UserPoolId: userPoolId,
      ClientId: clientId,
      AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
  );
  const token = AuthenticationResult?.AccessToken;
  if (token) return token;
  if (ChallengeName) {
    throw new ProbeError('login', 'login challenge', { challengeName: ChallengeName });
  }
  throw new ProbeError('login', 'unexpected response');
};
