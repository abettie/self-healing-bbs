import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';

export const CONFIG = {
  userPoolId: 'ap-northeast-1_EXAMPLE',
  userPoolClientId: 'example-client-id',
};

export const server = setupServer(http.get('*/config.json', () => HttpResponse.json(CONFIG)));
