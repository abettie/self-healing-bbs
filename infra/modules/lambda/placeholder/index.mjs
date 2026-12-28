// アプリをデプロイするまでの仮のコード
export const handler = async () => ({
  statusCode: 503,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ message: 'アプリがデプロイされていません' }),
});
