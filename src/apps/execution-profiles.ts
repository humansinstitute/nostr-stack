// App-owned release pins. Unlisted applications use their latest approved
// manifest, also pinned by the device signature on each request.
const releases = new Map([
  ['ambulando', new Map([[6, '687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c']])],
]);

export function supportsDeviceProfile(slug:string,version:number,checksum:string) {
  const profiles=releases.get(slug);
  return !profiles || profiles.get(version)===checksum;
}

// Only this installed release supports direct assignment. The decision table
// remains intact for historical pins and applications requiring review.
export function executionSubject(slug:string,version:number,checksum:string,family:string) {
  if(slug==='ambulando' && version===6 && supportsDeviceProfile(slug,version,checksum) &&
     family==='routine_decisions') {
    return {table:'routines',field:'routine_id',versionField:'version_id',
      eligible:(row:{state:string},action:string)=>row.state==='active' ||
        (action==='assign' && row.state==='paused') ||
        (action==='complete' && ['paused','archived'].includes(row.state))};
  }
}
