import { vi } from 'vitest';

interface Tokens {
  accessToken: { payload: { username: string }; toString: () => string };
  idToken: { toString: () => string };
}

export const PASSWORD = 'Dummy-password-123';

const tokens = (generation: number): Tokens => ({
  accessToken: {
    payload: { username: 'user01' },
    toString: () => `access-token-${generation}`,
  },
  idToken: { toString: () => 'id-token' },
});

/** 保管している token の代わり。 */
export const session: { tokens?: Tokens; generation: number } = { generation: 1 };

export const signedIn = () => {
  session.tokens = tokens(session.generation);
};

export const authError = (name: string) => Object.assign(new Error('English message'), { name });

const done = () => {
  signedIn();
  return Promise.resolve({ isSignedIn: true, nextStep: { signInStep: 'DONE' } });
};

export const authModule = {
  signIn: vi.fn<(input: { username: string; password: string }) => Promise<unknown>>(),
  confirmSignIn: vi.fn<(input: { challengeResponse: string }) => Promise<unknown>>(),
  signOut: vi.fn<() => Promise<void>>(),
  fetchAuthSession: vi.fn<(options: { forceRefresh?: boolean }) => Promise<{ tokens?: Tokens }>>(),
};

export const resetAuth = () => {
  delete session.tokens;
  session.generation = 1;
  authModule.signIn.mockReset().mockImplementation(done);
  authModule.confirmSignIn.mockReset().mockImplementation(done);
  authModule.signOut.mockReset().mockImplementation(() => {
    delete session.tokens;
    return Promise.resolve();
  });
  authModule.fetchAuthSession.mockReset().mockImplementation(({ forceRefresh }) => {
    if (forceRefresh && session.tokens) {
      session.generation += 1;
      signedIn();
    }
    return Promise.resolve({ tokens: session.tokens });
  });
};
