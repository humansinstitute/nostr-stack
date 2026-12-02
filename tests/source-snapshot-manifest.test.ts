import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { additive, digest, validateManifest, verifyReadProfile } from '../src/app-data/manifest';

test('approved compatibility fixture manifests retain their exact checksums',()=>{
  for(const name of ['v5.2','v5.3']) {
    const fixture=JSON.parse(readFileSync(new URL(`./fixtures/ambulando-app-data.release.${name}.json`,import.meta.url),'utf8'));
    validateManifest(fixture.manifest);
    expect(digest(fixture.manifest)).toBe(fixture.checksum);
    const next={...fixture.manifest,version:fixture.manifest.version+1,source_providers:{discussion:{provider_id:'retained-discussion',provider_version:1,checksum:'a'.repeat(64)}}};
    validateManifest(next);additive(fixture.manifest,next);verifyReadProfile(fixture.manifest,next);
    expect(digest(fixture.manifest)).toBe(fixture.checksum);
    expect(()=>additive(next,{...next,source_providers:{}})).toThrow('non_additive');
    expect(()=>validateManifest({...next,source_providers:{discussion:{...next.source_providers.discussion,sql:'SELECT secret'}}})).toThrow('invalid_fields');
  }
});
