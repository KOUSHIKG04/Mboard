// Vercel serverless function: every /api/*, /admin/api/* and /healthz request
// is rewritten here (see vercel.json). Static files come from public/ via the CDN.
import { createServerlessHandler } from '../src/serverless.js';

const handle = createServerlessHandler();

export default function handler(req, res) {
  return handle(req, res);
}
