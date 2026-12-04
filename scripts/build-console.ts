const result = await Bun.build({
  entrypoints: ['./src/console/crypto.ts'],
  outdir: './src/console/assets',
  naming: 'crypto.js',
  target: 'browser',
  minify: true,
});
if (!result.success) throw new Error(result.logs.join('\n'));
console.log('NStack browser crypto built from locked dependencies');

const claim = await Bun.build({entrypoints:['./src/installation/claim-client.ts'],outdir:'./src/console/assets',naming:'claim.js',target:'browser',minify:true});
if (!claim.success) throw new Error(claim.logs.join('\n'));
console.log('NStack claim UI built from locked Applesauce and Nostr dependencies');
