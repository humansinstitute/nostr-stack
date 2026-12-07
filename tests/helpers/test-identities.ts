// .env.example ships without identities so a copied file grants nobody
// administration. Source tests get fresh run-local identities when none are set.
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

for (const name of ['ADMIN_NPUB', 'FLIGHT_DECK_PG_APP_NPUB']) {
  if (!String(process.env[name] || '').trim().startsWith('npub1')) process.env[name] = nip19.npubEncode(getPublicKey(generateSecretKey()));
}
