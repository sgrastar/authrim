/// <reference lib="dom" />
/** Real Chromium ROR fetch and credential signatures; HTTPS stays entirely on loopback. */
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';

export async function relatedOriginBrowser(
  rpId: string,
  relatedOrigin: string,
  discovery: () => Promise<Response>,
  revoke: () => Promise<void>
) {
  const temporary = await mkdtemp(`${tmpdir()}/authrim-ror-`);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let discoveryRequests = 0;
  try {
    // Ephemeral test key is never written into the checkout or trusted by the OS.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${temporary}/key.pem`,
        '-out',
        `${temporary}/cert.pem`,
        '-days',
        '1',
        '-subj',
        `/CN=${rpId}`,
      ],
      { stdio: 'ignore' }
    );
    const publicKey = execFileSync('openssl', [
      'x509',
      '-in',
      `${temporary}/cert.pem`,
      '-pubkey',
      '-noout',
    ]);
    const spki = createHash('sha256')
      .update(execFileSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], { input: publicKey }))
      .digest('base64');
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers.host === rpId && req.url === '/.well-known/webauthn') {
        discoveryRequests++;
        const result = await discovery();
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(await result.text());
      } else {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><title>Local WebAuthn ROR test</title>');
      }
    };
    const httpsServer = createServer(
      {
        key: await readFile(`${temporary}/key.pem`),
        cert: await readFile(`${temporary}/cert.pem`),
      },
      (req, res) => {
        void handle(req, res).catch(() => {
          res.writeHead(500);
          res.end();
        });
      }
    );
    server = httpsServer;
    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    const port = (httpsServer.address() as { port: number }).port;
    browser = await chromium.launch({
      headless: true,
      args: [
        `--ignore-certificate-errors-spki-list=${spki}`,
        `--host-resolver-rules=MAP ${rpId} 127.0.0.1:${port},MAP ${new URL(relatedOrigin).hostname} 127.0.0.1:${port}`,
        '--no-proxy-server',
      ],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const signatures: boolean[] = [];
    // A LoginUI-issued credential signs on the RP, and a Direct Auth-issued one signs on LoginUI.
    for (const [registrationOrigin, authenticationOrigin] of [
      [`https://${rpId}`, relatedOrigin],
      [relatedOrigin, `https://${rpId}`],
    ]) {
      await page.goto(registrationOrigin);
      const creation = await generateRegistrationOptions({
        rpID: rpId,
        rpName: 'Authrim',
        userName: crypto.randomUUID(),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      const registration = await page.evaluate(async (serialized) => {
        const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(
          JSON.parse(serialized) as PublicKeyCredentialCreationOptionsJSON
        );
        return (
          (await navigator.credentials.create({ publicKey })) as PublicKeyCredential
        ).toJSON();
      }, JSON.stringify(creation));
      const verified = await verifyRegistrationResponse({
        response: registration as RegistrationResponseJSON,
        expectedChallenge: creation.challenge,
        expectedOrigin: registrationOrigin,
        expectedRPID: rpId,
        requireUserVerification: true,
      });
      if (!verified.verified || !verified.registrationInfo)
        throw new Error('Registration signature refused');
      await page.goto(authenticationOrigin);
      const request = await generateAuthenticationOptions({
        rpID: rpId,
        userVerification: 'required',
        allowCredentials: [{ id: verified.registrationInfo.credential.id }],
      });
      const assertion = await page.evaluate(async (serialized) => {
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(
          JSON.parse(serialized) as PublicKeyCredentialRequestOptionsJSON
        );
        return ((await navigator.credentials.get({ publicKey })) as PublicKeyCredential).toJSON();
      }, JSON.stringify(request));
      signatures.push(
        (
          await verifyAuthenticationResponse({
            response: assertion as AuthenticationResponseJSON,
            expectedChallenge: request.challenge,
            expectedOrigin: authenticationOrigin,
            expectedRPID: rpId,
            credential: verified.registrationInfo.credential,
            requireUserVerification: true,
          })
        ).verified
      );
    }
    await revoke();
    // A fresh context prevents a browser's positive ROR cache masking the server's opt-out.
    const deniedContext = await browser.newContext();
    const deniedPage = await deniedContext.newPage();
    await deniedPage.goto(relatedOrigin);
    const denial = await deniedPage.evaluate(async (id) => {
      try {
        await navigator.credentials.create({
          publicKey: {
            rp: { id, name: 'Authrim' },
            user: { id: new Uint8Array([1]), name: 'Denied', displayName: 'Denied' },
            challenge: new Uint8Array(32).fill(1),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            timeout: 3000,
          },
        });
        return 'unexpected_success';
      } catch (error) {
        return error instanceof DOMException ? error.name : 'unknown_error';
      }
    }, rpId);
    return { signatures, denial, discoveryRequests };
  } finally {
    await browser?.close();
    server?.closeAllConnections();
    const closingServer = server;
    if (closingServer?.listening)
      await new Promise<void>((resolve, reject) =>
        closingServer.close((error) => (error ? reject(error) : resolve()))
      );
    await rm(temporary, { recursive: true, force: true });
  }
}
