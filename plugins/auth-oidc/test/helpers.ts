import type { AuthProvider, ExternalIdentity, Logger } from "@quine/plugin-sdk";
import { OidcAuthProvider } from "../src/provider.js";
import { FakeProvider, mint, type FakeKey, type MintOptions } from "./fake-provider.js";

export const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
export const CALLBACK = "http://quine.test/auth/callback/oidc";

export async function setup(config: Record<string, unknown> = {}, deps: { now?: () => number; http?: { timeoutMs?: number; maxBytes?: number } } = {}) {
  const fake = new FakeProvider();
  await fake.start();
  const make = (extra: Record<string, unknown> = {}) =>
    new OidcAuthProvider({
      secrets: async (n) => ({ OIDC_CLIENT_ID: fake.clientId, OIDC_CLIENT_SECRET: fake.clientSecret })[n],
      config: { issuer: fake.issuer, ...config, ...extra },
      log: quiet,
      ...deps,
    });
  return { fake, provider: make(), make };
}

export async function begin(provider: AuthProvider): Promise<{ state: string; url: URL }> {
  const r = await provider.start({ callbackUrl: CALLBACK });
  if (r.kind !== "redirect") throw new Error("redirect erwartet");
  return { state: r.state, url: new URL(r.url) };
}

export function finish(provider: AuthProvider, state: string, input: Record<string, string> = {}): Promise<ExternalIdentity> {
  return provider.complete({ code: "code-1", state, ...input }, { callbackUrl: CALLBACK, expectedState: state });
}

/** Voller Ablauf: start, Anbieter antwortet mit einem ID-Token (Claims aus `extra`, Signatur nach `opts`), complete. */
export async function login(
  fake: FakeProvider,
  provider: AuthProvider,
  extra: Record<string, unknown> = {},
  opts: Partial<MintOptions> & { key?: FakeKey } = {},
): Promise<ExternalIdentity> {
  const { state } = await begin(provider);
  fake.answerWith(mint(fake.claims(state, extra), { key: opts.key ?? fake.keys[0]!, ...opts }));
  return finish(provider, state);
}
