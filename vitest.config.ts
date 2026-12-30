// vitest.config.ts — the tests run in the Workers runtime with the bindings of wrangler.toml. Every
// key is made here, for this run, so no deployment can ever trust one of them.
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sshLine } from './test/lib/ssh.ts';
import { LINE } from './test/lib/sshKeygen.ts';
import { parse } from 'smol-toml';
import { defineConfig } from 'vitest/config';

const pair = async (alg: string) => {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = async (key: CryptoKey) => ({ ...(await exportJWK(key)), kid: alg, alg });
  return { public: await jwk(publicKey), private: await jwk(privateKey) };
};
const [api, backend, access, stranger, owner, notOwner] = await Promise.all([pair('ES256'), pair('ES256'), pair('RS256'), pair('RS256'), pair('Ed25519'), pair('Ed25519')]);
const config = (path: string) => parse(readFileSync(path, 'utf8'));

/** What only the tests get: the private halves, and the names of the bindings. */
const test = {
  api: api.public,
  backend: backend.private,
  access: access.private,
  stranger: stranger.private,
  owner: owner.private,
  notOwner: notOwner.private,
  wrangler: config('./wrangler.toml'),
  configs: [config('./wrangler.toml'), config('./alerts/wrangler.toml')],
};
const secret = () => randomBytes(32).toString('base64url');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml', environment: 'staging' },
      miniflare: {
        bindings: {
          OPS_CALL_KEY: secret(),
          PROXY_SECRET: secret(),
          API_SERVICE_KEY: JSON.stringify(api.private),
          BACKEND_SERVICE_KEYS: JSON.stringify([backend.public]),
          ACCESS_ISSUER: 'https://team.cloudflareaccess.com',
          ACCESS_AUD: 'the-flips-application',
          ACCESS_KEYS: JSON.stringify({ keys: [access.public] }),
          ACCESS_EMAIL: 'owner@example.com',
          OWNER_KEYS: `${sshLine(owner.public)}\n${LINE}\n`,
          TEST: JSON.parse(JSON.stringify(test)),
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], restoreMocks: true },
});
