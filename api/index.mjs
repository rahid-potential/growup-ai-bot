/**
 * Vercel serverless entry point. vercel.json sends every request here; the portal handler
 * does the routing. The portal (database pool, core API) is created once per warm instance.
 */
import { createPortal } from '../web/portal.mjs';

let starting = null;

export default async function handler(req, res) {
  let portal;
  try {
    starting ??= createPortal(process.env);
    portal = await starting;
  } catch (error) {
    starting = null; // retry on the next request (e.g. after fixing a variable or a database hiccup)
    console.error(`Startup failed: ${error.message}`);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end('GrowUp AI is starting or misconfigured. Check the Vercel function logs.');
  }
  return portal.handler(req, res);
}

// The portal reads raw request bodies itself (exact bytes are needed for Messenger signatures).
export const config = { api: { bodyParser: false } };
