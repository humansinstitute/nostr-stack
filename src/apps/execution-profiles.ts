// App-owned release pins. Unlisted applications use their latest approved
// manifest, also pinned by the device signature on each request.
const releases = new Map([
  ['ambulando', new Map([
    [6, '687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c'],
    // Agents storage 7: additive over exactly 6 (Ambulando sol release-7 fixture).
    [7, '2ab2003e2a4ec6eca74598be63bf9f889925e124aa3c52f420fb3e6860a163f9'],
    [8, '7f490205ddfcfd5a486dda6809de9a965a705f5113cb68ea0e4beefcdaf8dc09'],
    [9, '3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3'],
  ])],
]);

export function supportsDeviceProfile(slug:string,version:number,checksum:string) {
  const profiles=releases.get(slug);
  return !profiles || profiles.get(version)===checksum;
}

// Storage 6–9 share the same direct Routine assignment contract.
export function executionSubject(slug:string,version:number,checksum:string,family:string) {
  if(slug==='ambulando' && version>=6 && version<=9 && supportsDeviceProfile(slug,version,checksum) &&
     family==='routine_decisions') {
    return {table:'routines',field:'routine_id',versionField:'version_id',
      eligible:(row:{state:string},action:string)=>row.state==='active' ||
        (action==='assign' && row.state==='paused') ||
        (action==='complete' && ['paused','archived'].includes(row.state))};
  }
}
