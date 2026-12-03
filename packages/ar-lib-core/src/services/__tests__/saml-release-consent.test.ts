/** The SAML consent challenge's metadata, read strictly (saml-release-consent.ts). */
import { describe, expect, it } from 'vitest';
import {
  readSamlReleaseConsentChallenge,
  readSamlReleaseConsentDecision,
} from '../saml-release-consent';

const NAMEID = '["nameid","urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"]';
const MAIL = '["attribute","mail",null]';
const GIVEN = '["attribute","jaGivenName",null]';

function challenge(release: Record<string, unknown> = {}) {
  return {
    protocol: 'saml',
    purpose: 'saml_release_consent',
    session_id: 'session-1',
    saml_request_id: '_request-1',
    saml_sp_entity_id: 'https://sp.example.edu/sp',
    idp_initiated: false,
    resume_path: '/saml/idp/sso?saml_request_id=_request-1',
    sp_name: 'Library',
    release: {
      items: [
        { key: NAMEID, kind: 'nameid', label: 'persistent', required: true },
        { key: MAIL, kind: 'attribute', label: 'Email', required: false },
        { key: GIVEN, kind: 'attribute', label: 'Given name (ja)', required: false },
      ],
      show_values: true,
      ask: 'once',
      purpose_statement_id: null,
      presentation_key: 'key-1',
      consent_generation: 0,
      ...release,
    },
  };
}

describe('the carried answers on a SAML consent challenge', () => {
  it('reads them when each names an item, approved and declined apart', () => {
    const read = readSamlReleaseConsentChallenge(
      challenge({ carried: { approved: [NAMEID], declined: [MAIL], revision: 3 } })
    );
    expect(read?.release?.carried).toEqual({ approved: [NAMEID], declined: [MAIL], revision: 3 });
    expect(readSamlReleaseConsentChallenge(challenge())?.release).not.toHaveProperty('carried');
  });

  it('refuses a key that is not an item, one named twice, a required item declined, or no revision', () => {
    const carried = (value: Record<string, unknown>) =>
      readSamlReleaseConsentChallenge(challenge({ carried: { revision: 1, ...value } }));
    expect(carried({ approved: ['["attribute","other",null]'], declined: [] })).toBeNull();
    expect(carried({ approved: [MAIL], declined: [MAIL] })).toBeNull();
    expect(carried({ approved: [], declined: [NAMEID] })).toBeNull();
    expect(carried({ approved: [] })).toBeNull();
    expect(carried({ approved: [MAIL], declined: [], revision: 0 })).toBeNull();
    expect(carried({ approved: [MAIL], declined: [], revision: '1' })).toBeNull();
    expect(readSamlReleaseConsentChallenge(challenge({ carried: 'all' }))).toBeNull();
  });
});

describe('the decision kept on a SAML consent challenge', () => {
  it('reads a decision that was not kept (superseded), and ignores any other marker value', () => {
    const base = { approved: false, approved_items: [], declined_items: [], decided_at: 1 };
    expect(readSamlReleaseConsentDecision({ ...base, superseded: true })).toEqual({
      ...base,
      superseded: true,
    });
    expect(readSamlReleaseConsentDecision({ ...base, superseded: 'yes' })).toEqual(base);
    expect(readSamlReleaseConsentDecision(base)).not.toHaveProperty('superseded');
  });
});
