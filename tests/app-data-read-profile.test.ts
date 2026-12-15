import { expect, test } from 'bun:test';
import { requireReadPair } from '../src/app-data/read-profile';

const read = {version:2, sha256:'a'.repeat(64)};
const storage = {version:3, sha256:'b'.repeat(64)};
const response = {
  contract:'app-data-v5', app_slug:'example', ready:true,
  manifest_version:'2', manifest_sha256:read.sha256,
  storage_manifest_version:'3', storage_manifest_sha256:storage.sha256,
  features:['manifest_read_profiles_v1'],
  read_profile:{version:'2',verified:true,selection:'x-nstack-app-data-manifest-version'},
};

test('an exact read and storage pair is required even at the same version number', () => {
  expect(() => requireReadPair(response,'example',read,storage)).not.toThrow();
  for (const [key,value] of Object.entries(response)) {
    const missing: Record<string,unknown> = {...response};
    delete missing[key];
    expect(() => requireReadPair(missing,'example',read,storage)).toThrow('incompatible_read_profile');
    expect(() => requireReadPair({...response,[key]:typeof value==='string'?'c'.repeat(64):false},
      'example',read,storage)).toThrow('incompatible_read_profile');
  }
  expect(() => requireReadPair(response,'example',read,{...storage,sha256:'c'.repeat(64)})).toThrow();
});

test('a held attempt cannot change profile on an unsafe or unverified response', () => {
  for (const patch of [{version:'1'},{verified:false},{selection:'default'}]) {
    expect(() => requireReadPair({...response,read_profile:{...response.read_profile,...patch}},
      'example',read,storage)).toThrow();
  }
  for (const code of ['unsafe_read_profile','unsupported_read_profile']) {
    expect(() => requireReadPair({code},'example',read,storage)).toThrow();
  }
});
