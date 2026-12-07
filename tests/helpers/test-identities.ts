// .env.example ships without identities so a copied file grants nobody
// administration. Under `bun test` only, fill identities that are unset or empty
// with fresh run-local ones; any value explicitly provided (even invalid) is kept,
// and tests or spawned processes that set their own environment are unaffected.
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

for (const name of ['ADMIN_NPUB', 'FLIGHT_DECK_PG_APP_NPUB']) {
  if (!String(process.env[name] || '').trim()) process.env[name] = nip19.npubEncode(getPublicKey(generateSecretKey()));
}
