// The upload address: a separate name for this app that skips Cloudflare
// (and its 100 MB limit), for clips sent straight from the admin's browser
// to Find the viewer (findUploads.js). UPLOAD_HOST, or "upload." in front
// of PUBLIC_HOST. Caddy only passes the upload route on from it, and
// onlyUploads (index.js) answers 404 to anything else that arrives there.

const UPLOAD_HOST = (process.env.UPLOAD_HOST || (process.env.PUBLIC_HOST ? `upload.${process.env.PUBLIC_HOST}` : '')).toLowerCase();
const UPLOAD_PATH = /^\/api\/viewing\/[^/]+\/find\/uploads$/;

function isUploadHost(req) {
  return Boolean(UPLOAD_HOST) && String(req.hostname || '').toLowerCase() === UPLOAD_HOST;
}

function onlyUploads(req, res, next) {
  if (!isUploadHost(req)) return next();
  if ((req.method === 'POST' || req.method === 'OPTIONS') && UPLOAD_PATH.test(req.path)) return next();
  res.status(404).type('text/plain').send('Not found');
}

module.exports = { UPLOAD_HOST, isUploadHost, onlyUploads };
