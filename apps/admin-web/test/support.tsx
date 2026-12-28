import { renderApp, session, signedIn } from '@self-healing-bbs/web-shared/test-support';
import { App } from '../src/app';

export * from '@self-healing-bbs/web-shared/test-support';

export const open = (path = '/') => renderApp(<App />, path);

export const openAdmin = (path = '/') => {
  session.groups = ['admin'];
  signedIn();
  return open(path);
};
