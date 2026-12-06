// Usage: node scripts/ci/oracle-latest-release.mjs
// Prints the tag of oracle/hospitality-api-docs' latest GitHub release.
//
// Runs without credentials, and all cluster CI shares one egress IP, so the
// REST API's unauthenticated quota (60 requests/hour per IP) is often spent
// by others. github.com's /releases/latest redirect names the same release and
// isn't counted against that quota, so it is asked first; the API is the
// fallback.
import { runMain } from './lib.mjs';

const REPOSITORY = 'oracle/hospitality-api-docs';

// The tag from github.com/<repo>/releases/latest, a redirect to
// /releases/tag/<tag> (or to /releases when there is none).
export async function latestReleaseFromRedirect(fetch = globalThis.fetch) {
  const url = `https://github.com/${REPOSITORY}/releases/latest`;
  const response = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  const location = response.headers.get('location') || '';
  const match =
    response.status >= 300 && response.status < 400
      ? /\/releases\/tag\/([^/?#]+)$/.exec(location)
      : null;
  if (!match)
    throw new Error(
      `github.com releases/latest: ${response.status} ${location}`.trim(),
    );
  return decodeURIComponent(match[1]);
}

export async function latestReleaseFromApi(fetch = globalThis.fetch) {
  const url = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
  const response = await fetch(url, {
    headers: { accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status}`);
  const { tag_name: tag } = await response.json();
  if (typeof tag !== 'string' || !tag)
    throw new Error('latest Oracle release has no tag_name');
  return tag;
}

export async function latestRelease(fetch = globalThis.fetch) {
  try {
    return await latestReleaseFromRedirect(fetch);
  } catch (redirectError) {
    try {
      return await latestReleaseFromApi(fetch);
    } catch (apiError) {
      throw new Error(`${redirectError.message}; ${apiError.message}`);
    }
  }
}

runMain(import.meta, async () => console.log(await latestRelease()));
