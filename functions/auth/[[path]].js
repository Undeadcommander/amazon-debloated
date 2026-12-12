// Cloudflare Pages Function for /auth/*. All logic lives in server/api.js so it can be tested in Node.
import { handle } from '../../server/api.js';

export const onRequest = ({ request, env }) => handle(request, env);
