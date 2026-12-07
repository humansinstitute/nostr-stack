// Unsigned expectations of ngit c2cc591d, not captured signer output.
// repo_ref.rs:940-1089; repo_state.rs:54-75; event_ordering.rs:175-181.
export const ngitCommit = 'c2cc591dcfae5d46dc178c0ea87e8bc1802f09b3';
export const relay = 'ws://npub1fu64hh9hes90w2808n8tjc2ajp5yhddjef0ctx4s7zmsgp6cwx4qgy4eg9.fips:41007/';
export const clone = 'http://npub1fu64hh9hes90w2808n8tjc2ajp5yhddjef0ctx4s7zmsgp6cwx4qgy4eg9.fips:41007/npub1rwzv24nmzfjypx2a8m264ws9vht3uxp5vpypnluuzl67n4waq78suk0wul/synthetic.git';
export const oid = '1234567890abcdef1234567890abcdef12345678'; // synthetic, no Git objects
export type Candidate = { kind: number; content: string; tags: string[][] };
export function candidates(): Candidate[] {
  // RepoRef: identifier/name synthetic, private=true, sole synthetic maintainer;
  // empty web/hashtags/upstream/blossoms/roles/moderators/extra_tags/events; no lead.
  // Explicit slash in RelayUrl input; clone remains a literal String.
  return [
    { kind: 22242, content: '', tags: [['relay', relay], ['challenge', 'unsigned-fixture']] },
    { kind: 30617, content: '', tags: [
      ['d', 'synthetic'], ['r', oid, 'euc'], ['name', 'synthetic'],
      ['description', 'Synthetic private PoC'], ['clone', clone], ['web'],
      ['relays', relay], ['alt', 'git repository: synthetic'], ['private', 'true'],
    ] },
    { kind: 30618, content: '', tags: [
      ['d', 'synthetic'], ['HEAD', 'ref: refs/heads/main'], ['refs/heads/main', oid],
    ] },
  ];
}
