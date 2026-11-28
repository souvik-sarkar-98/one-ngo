/**
 * Dev proxy for `ng serve`. /api and /webhooks go to the API (ONENGO_API_PORT, default 8080).
 * /user-guide is served from the guide page, user-guide.html, at the same address the built app uses.
 */
const apiPort = process.env.ONENGO_API_PORT ?? '8080';

export default {
  '/api': { target: `http://localhost:${apiPort}`, secure: false },
  '/webhooks': { target: `http://localhost:${apiPort}`, secure: false },
  '^/user-guide(\\?|$)': {
    target: 'http://127.0.0.1:4200',
    bypass: () => '/user-guide.html',
  },
};
