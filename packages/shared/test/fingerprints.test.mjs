import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalFingerprintJson,
  computeContentHash,
  computeDraftCacheKey,
  computeInputStamp,
  computeOwnerSelfProfileHash,
  hasMeaningfulAttribution,
  selectMatchedKnownPeople,
} from '../dist/fingerprints.js';

const sha = 'a'.repeat(64);
const uuid = '11111111-1111-4111-8111-111111111111';

test('hasMeaningfulAttribution covers all 12 persisted attribution fields and ignores default', () => {
  assert.equal(hasMeaningfulAttribution(undefined), false);
  assert.equal(hasMeaningfulAttribution({ version: 1, ownerRelation: 'unknown', basis: 'default' }), false);
  assert.equal(hasMeaningfulAttribution({
    version: 1, ownerRelation: 'unknown', basis: 'default',
    sourceContextDeclarations: [], sourceContextStatements: [],
    recordContextDeclarations: [], recordContextStatements: [],
  }), false);

  const cases = [
    { version: 1, ownerRelation: 'owner', basis: 'owner_material' },
    { version: 1, ownerRelation: 'unknown', basis: 'default', correction: { version: 1, ownerRelation: 'owner' } },
    { version: 1, ownerRelation: 'unknown', basis: 'default', sourceDeclaration: { sourceId: 's1', version: 1, ownerRelation: 'owner' } },
    { version: 1, ownerRelation: 'unknown', basis: 'default', materialDeclarations: { items: [], total: 0, digest: sha } },
    { version: 1, ownerRelation: 'unknown', basis: 'default', declarations: [] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', ownerStatements: [] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', importDeclarations: [] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', importStatements: [] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', sourceContextDeclarations: [{ sourceId: 's1', version: 1, fingerprint: sha }] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', sourceContextStatements: [{ sourceId: 's1', version: 1, description: 'note' }] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', recordContextDeclarations: [{ captureId: uuid, version: 1, fingerprint: sha }] },
    { version: 1, ownerRelation: 'unknown', basis: 'default', recordContextStatements: [{ captureId: uuid, version: 1, description: 'note' }] },
  ];
  for (const ctx of cases) {
    assert.equal(hasMeaningfulAttribution(ctx), true, JSON.stringify(ctx));
  }
});

test('computeContentHash and computeInputStamp isolate content from attribution and ignore key order', () => {
  const c1 = computeContentHash({ id: 'id-1', text: 'hello world', offset: 0, length: 11 });
  const c2 = computeContentHash({ id: 'id-1', text: 'hello world', offset: 0, length: 11 });
  const c3 = computeContentHash({ id: 'id-1', text: 'hello world', offset: 1, length: 10 });
  const c4 = computeContentHash({ id: 'id-1', text: 'hello world!', offset: 0, length: 12 });
  assert.equal(c1, c2);
  assert.match(c1, /^[a-f0-9]{64}$/);
  assert.notEqual(c1, c3);
  assert.notEqual(c1, c4);

  const b1 = computeContentHash({ bytes: Uint8Array.from([1, 2, 3]) });
  const b2 = computeContentHash({ bytes: Uint8Array.from([1, 2, 4]) });
  assert.notEqual(b1, b2);

  assert.equal(canonicalFingerprintJson({ b: 1, a: 2, c: undefined }), '{"a":2,"b":1}');

  const sDefault = computeInputStamp({ contentHash: c1 });
  const sExplicitDefault = computeInputStamp({
    contentHash: c1,
    attributionContext: { version: 1, ownerRelation: 'unknown', basis: 'default' },
  });
  assert.equal(sDefault, sExplicitDefault);

  const sOwnerA = computeInputStamp({
    contentHash: c1,
    attributionContext: { version: 1, ownerRelation: 'owner', basis: 'owner_material', correction: { version: 1, ownerRelation: 'owner' } },
  });
  const sOwnerB = computeInputStamp({
    contentHash: c1,
    attributionContext: { basis: 'owner_material', version: 1, correction: { ownerRelation: 'owner', version: 1 }, ownerRelation: 'owner' },
  });
  assert.equal(sOwnerA, sOwnerB);
  assert.notEqual(sOwnerA, sDefault);
  assert.notEqual(
    computeInputStamp({ contentHash: c1, annotationRevision: 1 }),
    computeInputStamp({ contentHash: c1, annotationRevision: 2 }),
  );
});

test('computeDraftCacheKey splits ownerIdentity into selfProfileHash + matchedKnownPeople slice', () => {
  const contentHash = computeContentHash({ id: 'rec-1', text: 'Called 陈明 about the Q4 release.', offset: 0, length: 31 });
  const inputStamp = computeInputStamp({ contentHash });
  const recipe = { id: 'mote.recording-extraction', version: '3', contract: 'range-evaluation@1' };

  const chen = { id: 'p-chen', name: '陈明', aliases: ['老陈'], phoneNumbers: ['139-0013-9000'], relation: '同事' };
  const unrelated = { id: 'p-wang', name: '王强', aliases: ['强哥'], phoneNumbers: ['13800138000'], relation: '健身教练' };

  const baseAmbient = {
    ownerIdentity: { version: 1, fingerprint: sha, canonicalName: '林舟', aliases: ['阿舟'], confirmed: true, personalMonologueIsOwner: true },
    voiceprintSpeakers: [{ speakerLabel: 'SPEAKER_00', name: '林舟', role: 'owner', confidence: 0.96, matchBasis: 'anchor' }],
    callParticipantContext: { isCallRecording: true, contactName: '陈明', phoneNumber: '13900139000', isServiceNumber: false, ownerAlwaysPresent: true, knownPersonName: '陈明', knownPersonRelation: '同事' },
  };

  const matchedBefore = selectMatchedKnownPeople([chen], { contactNames: ['陈明'], phoneNumbers: ['13900139000'], text: 'Called 陈明' });
  const matchedWithUnrelated = selectMatchedKnownPeople([chen, unrelated], { contactNames: ['陈明'], phoneNumbers: ['13900139000'], text: 'Called 陈明' });
  assert.deepEqual(matchedWithUnrelated, matchedBefore);

  const keyBefore = computeDraftCacheKey({ inputStamp, recipe, ambientContext: baseAmbient, matchedKnownPeople: matchedBefore });
  const keyUnrelated = computeDraftCacheKey({ inputStamp, recipe, ambientContext: baseAmbient, matchedKnownPeople: matchedWithUnrelated });
  assert.equal(keyUnrelated, keyBefore, 'adding an unrelated contact must NOT invalidate draft cache key');

  // Self profile change invalidates draft cache key.
  const keyRenamedOwner = computeDraftCacheKey({
    inputStamp,
    recipe,
    ambientContext: { ...baseAmbient, ownerIdentity: { ...baseAmbient.ownerIdentity, canonicalName: '林舟舟' } },
    matchedKnownPeople: matchedBefore,
  });
  assert.notEqual(keyRenamedOwner, keyBefore);

  // Unconfirmed -> confirmed invalidates draft cache key.
  assert.equal(computeOwnerSelfProfileHash({ confirmed: false, canonicalName: '林舟', aliases: [] }), null);
  const keyUnconfirmed = computeDraftCacheKey({ inputStamp, recipe, ambientContext: { ...baseAmbient, ownerIdentity: undefined }, matchedKnownPeople: matchedBefore });
  assert.notEqual(keyUnconfirmed, keyBefore);

  // Matching contact relation change invalidates draft cache key.
  const chenUpdated = { ...chen, relation: '合伙人' };
  const matchedUpdated = selectMatchedKnownPeople([chenUpdated, unrelated], { contactNames: ['陈明'], text: 'Called 陈明' });
  const keyMatchedUpdated = computeDraftCacheKey({ inputStamp, recipe, ambientContext: baseAmbient, matchedKnownPeople: matchedUpdated });
  assert.notEqual(keyMatchedUpdated, keyBefore);

  // Voiceprint change invalidates draft cache key.
  const keyVoiceprint = computeDraftCacheKey({
    inputStamp,
    recipe,
    ambientContext: {
      ...baseAmbient,
      voiceprintSpeakers: [
        ...baseAmbient.voiceprintSpeakers,
        { speakerLabel: 'SPEAKER_01', name: '陈明', role: 'contact', confidence: 0.91, matchBasis: 'anchor' },
      ],
    },
    matchedKnownPeople: matchedBefore,
  });
  assert.notEqual(keyVoiceprint, keyBefore);

  // Recipe change invalidates draft cache key.
  const keyRecipe = computeDraftCacheKey({ inputStamp, recipe: { ...recipe, version: '4' }, ambientContext: baseAmbient, matchedKnownPeople: matchedBefore });
  assert.notEqual(keyRecipe, keyBefore);
});
