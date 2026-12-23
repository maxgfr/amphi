// Stands in for @vercel/oidc, which the AI SDK's gateway loads to sign in to
// Vercel's own AI gateway from a Vercel server. amphi never selects that
// gateway, and the real package brings code that calls Vercel's token servers.
export async function getVercelOidcToken(): Promise<string> {
  throw new Error("The Vercel AI Gateway is not part of amphi");
}
