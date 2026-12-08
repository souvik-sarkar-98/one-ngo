/**
 * Dev proxy for `ng serve`. /inbox and /mail go to the sandbox API (SANDBOX_API_PORT, default 8095).
 * The sandbox speaks HTTPS with a local certificate. /inbox-app/ stays on this dev server.
 */
const apiPort = process.env.SANDBOX_API_PORT ?? '8095';
const target = `https://127.0.0.1:${apiPort}`;
const route = { target, secure: false, changeOrigin: true };

export default {
  '^/inbox$': route,
  '/inbox/': route,
  '/mail/': route,
};
