// Lambda の timeout（5 秒）で打ち切られる前に失敗させ、log に残す
export const awsClientConfig = {
  maxAttempts: 2,
  requestHandler: {
    connectionTimeout: 1000,
    requestTimeout: 1500,
    // 指定しないと、requestTimeout を過ぎても警告だけで失敗しない
    throwOnRequestTimeout: true,
  },
};
