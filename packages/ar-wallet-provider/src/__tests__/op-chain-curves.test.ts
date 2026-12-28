/** The curve and hash pairings the OP's chain check takes from a Wallet Provider's certificates. */
import { describe, expect, it } from 'vitest';
import {
  loadWalletAttestationAnchors,
  validateAttestationChain,
} from '@op-verifiers/wallet-attestation';
import { sha256, toHex } from '../domain/bytes';
import { makeCert } from './support/apple-fixture';
import { exportSpki, genPair } from './support/keys';
import { NOW } from './support/service-world';

type Curve = 'P-256' | 'P-384';
type Hash = 'SHA-256' | 'SHA-384';

const DAY = 86_400;
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const sha256Hex = async (bytes: Uint8Array) => toHex(await sha256(bytes));

/** A root, an intermediate it signs with `rootHash`, and a P-256 leaf signed with `leafHash`. */
async function chain(input: { caCurve: Curve; rootHash: Hash; leafHash: Hash }) {
  const root = await genPair(input.caCurve);
  const inter = await genPair(input.caCurve);
  const leaf = await genPair('P-256');
  const rootDer = await makeCert({
    subjectCn: 'Root',
    issuerCn: 'Root',
    subjectSpki: await exportSpki(root.publicKey),
    issuerKey: root.privateKey,
    issuerCurve: input.caCurve,
    hash: input.caCurve === 'P-384' ? 'SHA-384' : 'SHA-256',
    notBefore: NOW - 10 * DAY,
    notAfter: NOW + 900 * DAY,
    ca: true,
  });
  const interDer = await makeCert({
    subjectCn: 'Intermediate',
    issuerCn: 'Root',
    subjectSpki: await exportSpki(inter.publicKey),
    issuerKey: root.privateKey,
    issuerCurve: input.caCurve,
    hash: input.rootHash,
    notBefore: NOW - 10 * DAY,
    notAfter: NOW + 700 * DAY,
    ca: true,
  });
  const leafDer = await makeCert({
    subjectCn: 'leaf',
    issuerCn: 'Intermediate',
    subjectSpki: await exportSpki(leaf.publicKey),
    issuerKey: inter.privateKey,
    issuerCurve: input.caCurve,
    hash: input.leafHash,
    notBefore: NOW - DAY,
    notAfter: NOW + 30 * DAY,
    ca: false,
  });
  const anchors = await loadWalletAttestationAnchors([
    { certificate: b64(rootDer), sha256: await sha256Hex(rootDer), label: 'root' },
  ]);
  return validateAttestationChain([b64(leafDer), b64(interDer)], anchors, NOW);
}

describe('the OP chain check and the curves of a Wallet Provider CA', () => {
  it('takes a P-256 chain signed with SHA-256', async () => {
    expect(
      await chain({ caCurve: 'P-256', rootHash: 'SHA-256', leafHash: 'SHA-256' })
    ).toMatchObject({ ok: true });
  });

  it('takes a P-384 chain signed with SHA-384, over a P-256 leaf', async () => {
    expect(
      await chain({ caCurve: 'P-384', rootHash: 'SHA-384', leafHash: 'SHA-384' })
    ).toMatchObject({ ok: true });
  });

  it('refuses a leaf a P-384 intermediate signed with SHA-256', async () => {
    expect(
      await chain({ caCurve: 'P-384', rootHash: 'SHA-384', leafHash: 'SHA-256' })
    ).toMatchObject({ ok: false, error: 'attestation_chain_invalid' });
  });

  it('refuses a leaf a P-256 intermediate signed with SHA-384', async () => {
    expect(
      await chain({ caCurve: 'P-256', rootHash: 'SHA-256', leafHash: 'SHA-384' })
    ).toMatchObject({ ok: false, error: 'attestation_chain_invalid' });
  });

  it('does not trust an intermediate its P-384 anchor signed with SHA-256', async () => {
    expect(
      await chain({ caCurve: 'P-384', rootHash: 'SHA-256', leafHash: 'SHA-384' })
    ).toMatchObject({ ok: false, error: 'attestation_chain_untrusted' });
  });
});
