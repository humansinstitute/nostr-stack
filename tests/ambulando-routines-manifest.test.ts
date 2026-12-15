import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { additive, digest, validateManifest, type Manifest } from '../src/app-data/manifest';
import { ROUTINES_APP_SLUG, VERBS, routinesManifest, routinesSuccessor, routinesTables } from '../src/apps/ambulando-routines/manifest';

const base = (JSON.parse(readFileSync('src/installation/ambulando-app-data.release.v5.3.json', 'utf8')).manifest) as Manifest;

describe('Ambulando Routines manifest', () => {
  test('standalone manifest passes the engine grammar and is deterministic', () => {
    const m = routinesManifest();
    expect(() => validateManifest(m)).not.toThrow();
    expect(m.app_slug).toBe(ROUTINES_APP_SLUG);
    expect(digest(m)).toBe(digest(routinesManifest()));
  });
  test('successor of the released Ambulando manifest is additive and keeps a legacy read profile', () => {
    const next = routinesSuccessor(base);
    expect(() => validateManifest(next)).not.toThrow();
    expect(() => additive(base, next)).not.toThrow();
    expect(next.legacy_read_version).toBe(base.version);
    for (const [name, table] of Object.entries(base.tables)) expect(digest(next.tables[name])).toBe(digest(table));
  });
  test('successor refuses a colliding table name instead of replacing it', () => {
    const clash = structuredClone(base); clash.tables.routines = routinesTables().routines;
    expect(() => routinesSuccessor(clash)).toThrow('table_name_collision:routines');
  });
  test('approvals need resource.manage while authoring needs only write', () => {
    const m = routinesManifest();
    expect(m.verbs[VERBS.approve]).toBe('resource.manage');
    expect(m.tables.routine_approvals.policy.insert).toBe(VERBS.approve);
    expect(m.tables.routine_approvals.policy.update_any).toBeUndefined();
    for (const t of ['routines', 'routine_versions', 'routine_steps', 'routine_triggers', 'run_jobs']) expect(m.tables[t].policy.insert).toBe(VERBS.write);
  });
  test('removing or loosening a declared rule is non-additive', () => {
    const m = routinesManifest(2);
    const loosened = structuredClone(m); delete (loosened.tables.run_jobs.columns.state as any).transitions;
    expect(() => additive(m, loosened)).toThrow();
  });
});
