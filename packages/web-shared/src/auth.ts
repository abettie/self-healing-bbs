// aws-amplify/auth を呼ぶのは、この file だけにする
import { Amplify } from 'aws-amplify';
import { confirmSignIn, fetchAuthSession, signIn, signOut } from 'aws-amplify/auth';
import type { SignInOutput } from 'aws-amplify/auth';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { sessionStorage as sessionKeyValueStorage } from 'aws-amplify/utils';
import type { AppConfig } from './config';
import { UserFacingError } from './errors';

export interface Session {
  accessToken: string;
  username: string;
  isAdmin: boolean;
}

export type SignInResult =
  ({ status: 'done' } & Pick<Session, 'username' | 'isAdmin'>) | { status: 'new-password' };

export const PASSWORD_RULE = '12 文字以上で、英大文字、英小文字、数字を含めてください';

const CREDENTIALS_MESSAGE =
  'メールアドレスまたはパスワードが違います。仮パスワードは期限が切れている可能性があります。ログインできない場合は、管理者に連絡してください';
const RESET_MESSAGE = 'パスワードの再設定が必要です。管理者に連絡してください';
const THROTTLED_MESSAGE = '試行が多すぎます。時間をおいてから、もう一度試してください';
const UNAVAILABLE_MESSAGE = 'ログインできません。管理者に連絡してください';
const CHALLENGE_EXPIRED_MESSAGE =
  '手続きの有効期限が切れました。「最初からやり直す」を押して、もう一度ログインしてください';

const MESSAGES: Record<string, string> = {
  NotAuthorizedException: CREDENTIALS_MESSAGE,
  UserNotFoundException: CREDENTIALS_MESSAGE,
  InvalidPasswordException: `パスワードは ${PASSWORD_RULE}`,
  PasswordResetRequiredException: RESET_MESSAGE,
  TooManyRequestsException: THROTTLED_MESSAGE,
  LimitExceededException: THROTTLED_MESSAGE,
  NetworkError: '通信できません。ネットワークの接続を確認してください',
};

// 更新を何度試しても成功しないもの。NotAuthorizedException は、例外ではなく tokens なしになる
const SESSION_LOST = [
  'UserNotFoundException',
  'TokenRevokedException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
  'RefreshTokenReuseException',
];

const errorName = (error: unknown): string => (error instanceof Error ? error.name : '');

const toLoginError = (error: unknown, overrides: Record<string, string> = {}): UserFacingError => {
  if (error instanceof UserFacingError) return error;
  const name = errorName(error);
  return new UserFacingError(overrides[name] ?? MESSAGES[name] ?? UNAVAILABLE_MESSAGE);
};

export const configureAuth = ({ userPoolId, userPoolClientId }: AppConfig): void => {
  Amplify.configure({
    Auth: { Cognito: { userPoolId, userPoolClientId, loginWith: { email: true } } },
  });
  // tab を閉じたら消えるようにする
  cognitoUserPoolsTokenProvider.setKeyValueStorage(sessionKeyValueStorage);
};

/** ログインしていないか、更新できなければ null。通信の失敗は例外。 */
export const getSession = async ({ forceRefresh = false } = {}): Promise<Session | null> => {
  try {
    const { tokens } = await fetchAuthSession({ forceRefresh });
    const username = tokens?.accessToken.payload.username;
    if (!tokens || typeof username !== 'string') return null;
    // 画面の出し分けに使うだけで、認可は API が行う
    const groups = tokens.accessToken.payload['cognito:groups'];
    const isAdmin = Array.isArray(groups) && groups.includes('admin');
    return { accessToken: tokens.accessToken.toString(), username, isAdmin };
  } catch (error) {
    if (SESSION_LOST.includes(errorName(error))) return null;
    throw error;
  }
};

const toResult = async ({ nextStep }: SignInOutput): Promise<SignInResult> => {
  switch (nextStep.signInStep) {
    case 'DONE': {
      const session = await getSession();
      if (!session) throw new UserFacingError(UNAVAILABLE_MESSAGE);
      return { status: 'done', username: session.username, isAdmin: session.isAdmin };
    }
    case 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED':
      return { status: 'new-password' };
    case 'RESET_PASSWORD':
      throw new UserFacingError(RESET_MESSAGE);
    default:
      throw new UserFacingError(UNAVAILABLE_MESSAGE);
  }
};

export const signInWithPassword = async (
  email: string,
  password: string,
): Promise<SignInResult> => {
  const input = { username: email.trim(), password };
  try {
    const output = await signIn(input).catch(async (error: unknown) => {
      if (errorName(error) !== 'UserAlreadyAuthenticatedException') throw error;
      // 前の token が残っていると、ログインできない
      await signOut();
      return signIn(input);
    });
    return await toResult(output);
  } catch (error) {
    throw toLoginError(error);
  }
};

export const submitNewPassword = async (password: string): Promise<SignInResult> => {
  try {
    return await toResult(await confirmSignIn({ challengeResponse: password }));
  } catch (error) {
    throw toLoginError(error, {
      NotAuthorizedException: CHALLENGE_EXPIRED_MESSAGE,
      SignInException: CHALLENGE_EXPIRED_MESSAGE,
    });
  }
};

export const clearSession = async (): Promise<void> => {
  await signOut();
};
