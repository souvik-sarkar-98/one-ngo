/**
 * Dev proxy for `ng serve`. /op goes to the console API (CONSOLE_API_PORT, default 9090).
 */
const apiPort = process.env.CONSOLE_API_PORT ?? '9090';

export default {
  '/op': { target: `http://localhost:${apiPort}`, secure: false },
};
